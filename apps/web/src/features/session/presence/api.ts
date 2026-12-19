import { SessionPresenceSchema, type SessionPresence } from '@app/protocol';
import { queryOptions } from '@tanstack/react-query';
import { apiJson, apiVoid } from '../../../lib/http';

function sessionPath(sessionId: string): string {
  return `/api/sessions/${encodeURIComponent(sessionId)}`;
}

let pageId: string | undefined;

/**
 * Returns an id unique to this browser tab, including on insecure local origins.
 * @returns The page id shared by the presence and composer hooks.
 */
export function presencePageId(): string {
  if (pageId !== undefined) return pageId;
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  pageId = [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join('-');
  return pageId;
}

/**
 * The shared query for the title and composer to read a session's current presence.
 * @param sessionId - Session id.
 * @returns Query options for the presence snapshot.
 */
export function sessionPresenceQuery(sessionId: string) {
  return queryOptions({
    queryKey: ['session-presence', sessionId] as const,
    queryFn: () => apiJson('GET', `${sessionPath(sessionId)}/presence`, SessionPresenceSchema),
    retry: false,
  });
}

/**
 * Renews the viewer heartbeat for this tab.
 * @param sessionId - Session id.
 * @returns Once the request has been applied.
 */
export function sendPresenceHeartbeat(sessionId: string): Promise<void> {
  return apiVoid('PUT', `${sessionPath(sessionId)}/presence/${presencePageId()}`);
}

/**
 * Builds the URL for signal-only presence updates.
 * @param sessionId - Session id.
 * @returns The SSE path.
 */
export function presenceStreamPath(sessionId: string): string {
  return `${sessionPath(sessionId)}/presence/stream`;
}

/**
 * Removes the tab's presence on page close or navigation, when possible.
 * @param sessionId - Session id.
 */
export function leaveSessionPresence(sessionId: string): void {
  void fetch(`${sessionPath(sessionId)}/presence/${presencePageId()}`, {
    method: 'DELETE',
    keepalive: true,
  }).catch(() => undefined);
}

/**
 * Requests or renews this page's composer lease, or takes over explicitly.
 * @param sessionId - Session id.
 * @param takeover - Whether this was an explicit takeover.
 * @returns The updated snapshot.
 */
export function claimComposerLease(sessionId: string, takeover: boolean): Promise<SessionPresence> {
  const path = `${sessionPath(sessionId)}/composer-lease/${presencePageId()}`;
  return takeover
    ? apiJson('POST', `${path}/takeover`, SessionPresenceSchema)
    : apiJson('PUT', path, SessionPresenceSchema);
}

/**
 * Releases the lease if it is still held by this tab.
 * @param sessionId - Session id.
 * @returns Once the request has been applied.
 */
export function releaseComposerLease(sessionId: string): Promise<void> {
  return apiVoid('DELETE', `${sessionPath(sessionId)}/composer-lease/${presencePageId()}`);
}
