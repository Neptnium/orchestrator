import {
  BrowserApiErrorSchema,
  BrowserCommandSchema,
  BrowserNavigateUrlSchema,
  browserStreamPath,
  normalizeBrowserUrlInput,
  type BrowserCommand,
  type BrowserErrorCode,
} from '@app/protocol';
import { ApiRequestError, apiVoid, errorMessage } from '../../../../lib/http';

/** Reason a browser command failed, including older servers without the route. */
export interface BrowserCommandFailure {
  /** Protocol error code, or a fallback for responses without one. */
  code: BrowserErrorCode | 'not_configured' | 'request_failed';
  /** Message for the browser controls. */
  message: string;
}

/**
 * Normalizes an address and uses the protocol's validation message on invalid input.
 *
 * @param input - Text the user entered.
 * @returns A navigate command or its validation message.
 */
export function browserNavigation(input: string): BrowserCommand | string {
  const text = input.trim();
  const address = BrowserNavigateUrlSchema.safeParse(normalizeBrowserUrlInput(text) ?? text);
  if (!address.success) return address.error.issues[0]?.message ?? 'Enter a browser address.';
  return { op: 'navigate', url: address.data };
}

/**
 * Submits one navigation command. The session stream reports the resulting page.
 *
 * @param sessionId - Session that owns the browser.
 * @param command - Command to send.
 * @returns A failure to show, or null on success.
 */
export async function sendBrowserCommand(
  sessionId: string,
  command: BrowserCommand,
): Promise<BrowserCommandFailure | null> {
  try {
    await apiVoid(
      'POST',
      `/api/sessions/${encodeURIComponent(sessionId)}/browser/commands`,
      BrowserCommandSchema.parse(command),
    );
    return null;
  } catch (error) {
    if (error instanceof ApiRequestError) {
      const parsed = BrowserApiErrorSchema.safeParse(error.body);
      if (parsed.success) return parsed.data;
      if (error.status === 404 || error.status === 501) {
        return {
          code: 'not_configured',
          message: 'Browser commands are unavailable on this server.',
        };
      }
    }
    return { code: 'request_failed', message: errorMessage(error) };
  }
}

/**
 * Opens the same-origin, cookie-authenticated viewer transport.
 *
 * @param sessionId - Session to watch.
 * @returns The receive-only WebSocket delivering binary frames as ArrayBuffers.
 */
export function openBrowserViewer(sessionId: string): WebSocket {
  const url = new URL(browserStreamPath(sessionId), window.location.href);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  const socket = new WebSocket(url);
  socket.binaryType = 'arraybuffer';
  return socket;
}
