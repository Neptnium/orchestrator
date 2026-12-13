import {
  type ClientRequest,
  request as httpRequest,
  type IncomingHttpHeaders,
  type RequestOptions,
} from 'node:http';
import { request as httpsRequest } from 'node:https';
import {
  BedrockRuntimeClient,
  type BedrockRuntimeClientConfig,
  BedrockRuntimeServiceException,
  CountTokensCommand,
  InvokeModelCommand,
  InvokeModelWithResponseStreamCommand,
  type ResponseStream,
} from '@aws-sdk/client-bedrock-runtime';
import { AssumeRoleCommand, STSClient, type STSClientConfig } from '@aws-sdk/client-sts';
import { Injectable } from '@nestjs/common';
import { JWT } from 'google-auth-library';
import { z } from 'zod';
import { secrets } from '../common/secrets.js';
import type { ModelProviderCredentials } from './model-provider-credentials.js';

type AwsCredentials = NonNullable<ModelProviderCredentials['aws']>;

/** A provider response in the stream format expected by the agent. */
export interface ModelProviderResponse {
  status: number;
  headers: IncomingHttpHeaders;
  body: AsyncIterable<Uint8Array>;
  /** Releases a provider-owned stream or connection. */
  dispose?(): void;
}

/** The fields needed for Google OAuth; the server fixes the token URL and scopes. */
const ServiceAccount = z.object({
  type: z.literal('service_account'),
  client_email: z.email(),
  private_key: z.string().min(1),
});

/** The transport for direct, Azure, Vertex, and SigV4-signed Bedrock requests. */
@Injectable()
export class ModelProviderTransport {
  private readonly vertexClients = new Map<string, JWT>();

  /**
   * Opens a direct HTTP(S) request without following redirects.
   * @param url - Fully constructed model endpoint.
   * @param options - Request headers, method and cancellation signal.
   * @returns The outbound HTTP request.
   */
  http(url: URL, options: RequestOptions): ClientRequest {
    return (url.protocol === 'https:' ? httpsRequest : httpRequest)(url, options);
  }

  /**
   * Exchanges a service account assertion for a Google access token and reuses it until expiry.
   * @param serviceAccount - Server-only service account JSON.
   * @returns An OAuth bearer token for Vertex AI.
   */
  async vertexToken(serviceAccount: string): Promise<string> {
    let client = this.vertexClients.get(serviceAccount);
    if (client === undefined) {
      const account = ServiceAccount.parse(JSON.parse(serviceAccount));
      secrets.add(account.private_key);
      client = new JWT({
        email: account.client_email,
        key: account.private_key,
        scopes: ['https://www.googleapis.com/auth/cloud-platform'],
      });
      this.vertexClients.set(serviceAccount, client);
    }
    const { token } = await client.getAccessToken();
    if (!token) throw new Error('Vertex AI credentials did not return an access token');
    secrets.addExpiring(token, new Date(client.credentials.expiry_date ?? Date.now() + 3_600_000));
    return token;
  }

  /**
   * Creates the SDK client that signs Bedrock runtime requests using SigV4.
   * @param config - Region and explicit AWS credentials for this request.
   * @returns The Bedrock runtime client.
   */
  bedrockClient(config: BedrockRuntimeClientConfig): BedrockRuntimeClient {
    return new BedrockRuntimeClient(config);
  }

  /**
   * Creates the regional AWS STS client used for optional role assumption.
   * @param config - Region and explicit source credentials.
   * @returns The STS client.
   */
  stsClient(config: STSClientConfig): STSClient {
    return new STSClient(config);
  }

  /**
   * Invokes a Claude model in Bedrock and converts its binary event stream to Anthropic SSE.
   * @param input - Selected region, credentials, operation, and encoded model request.
   * @param signal - Cancels the provider call.
   * @returns The response as JSON or a stream of SSE events.
   */
  async bedrock(
    input: {
      region: string;
      credentials: AwsCredentials;
      roleArn: string | undefined;
      modelId: string;
      body: Uint8Array;
      mode: 'count' | 'stream' | 'json';
    },
    signal: AbortSignal,
  ): Promise<ModelProviderResponse> {
    const { region, roleArn, modelId, body, mode } = input;
    const source = input.credentials;
    const credentials =
      roleArn === undefined ? source : await this.assumeRole(region, source, roleArn, signal);
    signal.throwIfAborted();
    const client = this.bedrockClient({
      region,
      credentials,
      ignoreConfiguredEndpointUrls: true,
      authSchemePreference: [],
      maxAttempts: 1,
    });
    const abortSignal = signal;
    const dispose = (): void => {
      signal.removeEventListener('abort', dispose);
      client.destroy();
    };
    signal.addEventListener('abort', dispose, { once: true });
    let streaming = false;
    try {
      if (mode === 'count') {
        const answer = await client.send(
          new CountTokensCommand({
            modelId,
            input: { invokeModel: { body } },
          }),
          { abortSignal },
        );
        return jsonResponse(answer.$metadata.httpStatusCode ?? 200, {
          input_tokens: answer.inputTokens,
        });
      }
      const request = {
        modelId,
        body,
        contentType: 'application/json',
        accept: 'application/json',
      };
      if (mode === 'stream') {
        const answer = await client.send(new InvokeModelWithResponseStreamCommand(request), {
          abortSignal,
        });
        if (answer.body === undefined) throw new Error('Bedrock returned an empty stream');
        streaming = true;
        return {
          status: answer.$metadata.httpStatusCode ?? 200,
          headers: { 'content-type': 'text/event-stream' },
          body: bedrockEvents(answer.body),
          dispose,
        };
      }
      const answer = await client.send(new InvokeModelCommand(request), { abortSignal });
      return {
        status: answer.$metadata.httpStatusCode ?? 200,
        headers: { 'content-type': answer.contentType ?? 'application/json' },
        body: bytes(answer.body),
      };
    } catch (error) {
      if (!(error instanceof BedrockRuntimeServiceException)) throw error;
      const status = error.$metadata.httpStatusCode ?? 502;
      return jsonResponse(status, anthropicError(status));
    } finally {
      if (!streaming) dispose();
    }
  }

  private async assumeRole(
    region: string,
    credentials: AwsCredentials,
    roleArn: string,
    abortSignal: AbortSignal,
  ): Promise<AwsCredentials> {
    const sts = this.stsClient({
      region,
      credentials,
      ignoreConfiguredEndpointUrls: true,
      maxAttempts: 1,
    });
    try {
      const { Credentials: role } = await sts.send(
        new AssumeRoleCommand({
          RoleArn: roleArn,
          RoleSessionName: 'orch-model-gateway',
          DurationSeconds: 900,
        }),
        { abortSignal },
      );
      if (!role?.AccessKeyId || !role.SecretAccessKey || !role.SessionToken) {
        throw new Error('AWS STS returned incomplete credentials');
      }
      return {
        accessKeyId: role.AccessKeyId,
        secretAccessKey: role.SecretAccessKey,
        sessionToken: role.SessionToken,
      };
    } finally {
      sts.destroy();
    }
  }
}

async function* bytes(body: Uint8Array): AsyncGenerator<Uint8Array> {
  yield Promise.resolve(body);
}

function jsonResponse(status: number, body: unknown): ModelProviderResponse {
  return {
    status,
    headers: { 'content-type': 'application/json' },
    body: bytes(Buffer.from(JSON.stringify(body))),
  };
}

function anthropicError(status: number) {
  const type =
    status === 429
      ? 'rate_limit_error'
      : status === 400
        ? 'invalid_request_error'
        : status === 401 || status === 403
          ? 'permission_error'
          : 'api_error';
  return { type: 'error', error: { type, message: 'Bedrock could not complete the request' } };
}

async function* bedrockEvents(events: AsyncIterable<ResponseStream>): AsyncGenerator<Uint8Array> {
  for await (const event of events) {
    const chunk = event.chunk?.bytes;
    if (chunk === undefined) {
      const status = event.throttlingException !== undefined ? 429 : 502;
      yield Buffer.from(`event: error\ndata: ${JSON.stringify(anthropicError(status))}\n\n`);
      return;
    }
    // Parse the event type and keep the provider data intact, without treating
    // any embedded newlines as SSE fields.
    const data = Buffer.from(chunk).toString('utf8');
    const decoded: unknown = JSON.parse(data);
    const type = z.object({ type: z.string().regex(/^[a-z_]+$/) }).parse(decoded).type;
    yield Buffer.from(
      `event: ${type}\n${data
        .split(/\r\n|\r|\n/)
        .map((line) => `data: ${line}`)
        .join('\n')}\n\n`,
    );
  }
}
