import { lookup } from 'node:dns/promises';
import { request } from 'node:https';
import { Injectable } from '@nestjs/common';
import type { ChatDestination, ChatProvider } from '@app/protocol';
import { publicPushAddress, PushEndpointRejected } from './push-transport.js';

const workflowPath = /\/workflows\/[^/]+\/triggers\/[^/]+\/paths\/invoke$/;

/**
 * Checks the destination against the provider's HTTPS endpoints.
 * @param destination - Write-only delivery settings.
 * @returns Provider matching the destination kind.
 * @throws Error if the credential or endpoint is invalid.
 */
export function validateChatDestination(destination: ChatDestination): ChatProvider {
  if (destination.kind === 'slack_bot') {
    if (!/^xoxb-[A-Za-z0-9-]+$/.test(destination.botToken)) throw new Error('Invalid bot token');
    return 'slack';
  }
  const url = URL.parse(destination.webhookUrl);
  if (
    url === null ||
    url.protocol !== 'https:' ||
    url.username !== '' ||
    url.password !== '' ||
    url.port !== '' ||
    url.hash !== ''
  ) {
    throw new Error('Invalid webhook URL');
  }
  const { hostname, pathname } = url;
  if (destination.kind === 'slack_webhook') {
    if (
      ['hooks.slack.com', 'hooks.slack-gov.com'].includes(hostname) &&
      /^\/services\/[^/]+\/[^/]+\/[^/]+$/.test(pathname) &&
      url.search === ''
    ) {
      return 'slack';
    }
  } else {
    const connectorHost =
      hostname.endsWith('.webhook.office.com') || hostname === 'outlook.office.com';
    const workflowHost =
      hostname.endsWith('.logic.azure.com') || hostname.endsWith('.api.powerplatform.com');
    if (
      (connectorHost && /^\/webhook(?:b2)?\//.test(pathname)) ||
      (workflowHost && workflowPath.test(pathname) && url.searchParams.has('sig'))
    ) {
      return 'teams';
    }
  }
  throw new Error('Invalid webhook URL for this provider');
}

/** One outbound chat attempt. Transient errors can be retried by the worker. */
export type ChatSendResult = 'accepted' | 'rejected' | 'retry';

/** Sends chat messages using the provider's API or HTTPS webhook. */
@Injectable()
export class ChatTransport {
  /**
   * Sends one message with a bounded timeout, response size and public DNS resolution.
   * @param destination - Stored endpoint and credentials.
   * @param payload - Provider-specific message body.
   * @param signal - Delivery attempt cancellation.
   * @returns Whether the provider accepted the message, rejected it, or can be retried.
   */
  async send(
    destination: ChatDestination,
    payload: object,
    signal: AbortSignal,
  ): Promise<ChatSendResult> {
    try {
      validateChatDestination(destination);
    } catch {
      return 'rejected';
    }
    const endpoint = new URL(
      destination.kind === 'slack_bot'
        ? 'https://slack.com/api/chat.postMessage'
        : destination.webhookUrl,
    );
    try {
      const address = publicPushAddress(await lookup(endpoint.hostname, { all: true }));
      const body = JSON.stringify(payload);
      return await new Promise<ChatSendResult>((resolve, reject) => {
        const delivery = request(
          endpoint,
          {
            method: 'POST',
            agent: false,
            family: address.family,
            lookup: (_host, _options, callback) => {
              callback(null, address.address, address.family);
            },
            signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]),
            headers: {
              'Content-Type': 'application/json',
              'Content-Length': Buffer.byteLength(body),
              ...(destination.kind === 'slack_bot'
                ? { Authorization: `Bearer ${destination.botToken}` }
                : {}),
            },
          },
          (response) => {
            const status = response.statusCode ?? 500;
            if (status < 200 || status >= 300) {
              resolve(status >= 500 || status === 408 || status === 429 ? 'retry' : 'rejected');
              response.destroy();
              return;
            }
            const chunks: Buffer[] = [];
            let size = 0;
            response.on('data', (chunk: Buffer) => {
              size += chunk.length;
              if (size > 16_384) {
                resolve('rejected');
                response.destroy();
              } else {
                chunks.push(chunk);
              }
            });
            response.on('error', reject);
            response.on('end', () => {
              resolve(responseResult(destination, Buffer.concat(chunks).toString('utf8')));
            });
          },
        );
        delivery.on('error', reject);
        delivery.end(body);
      });
    } catch (error) {
      return error instanceof PushEndpointRejected ? 'rejected' : 'retry';
    }
  }
}

function responseResult(destination: ChatDestination, body: string): ChatSendResult {
  switch (destination.kind) {
    case 'slack_webhook':
      return body.trim() === 'ok' ? 'accepted' : 'rejected';
    case 'slack_bot': {
      try {
        const result = JSON.parse(body) as { ok?: unknown; error?: unknown } | null;
        if (result?.ok === true) return 'accepted';
        if (result?.error === 'ratelimited' || result?.error === 'internal_error') return 'retry';
      } catch {
        return 'retry';
      }
      return 'rejected';
    }
    case 'teams_webhook':
      // Legacy connectors can report throttling in a successful HTTP response.
      if (body.includes('HTTP error 429')) return 'retry';
      return 'accepted';
  }
}
