import { SESSION_HEARTBEAT_MS } from '@app/protocol';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import {
  leaveSessionPresence,
  presenceStreamPath,
  sendPresenceHeartbeat,
  sessionPresenceQuery,
} from './api';

/**
 * Tracks an open session page and refreshes the presence query on live signals.
 * @param sessionId - Open session.
 * @param enabled - Whether the page has loaded readable session details.
 * @returns The current presence query.
 */
export function useSessionPresence(sessionId: string, enabled: boolean) {
  const client = useQueryClient();
  const result = useQuery({ ...sessionPresenceQuery(sessionId), enabled });
  const available = result.data !== undefined;
  useEffect(() => {
    if (!enabled || !available) return;
    let open = true;
    const queryKey = sessionPresenceQuery(sessionId).queryKey;
    const refresh = () => {
      if (open) void client.invalidateQueries({ queryKey });
    };
    const heartbeat = () => {
      void sendPresenceHeartbeat(sessionId).then(refresh, refresh);
    };
    const leave = () => {
      leaveSessionPresence(sessionId);
    };
    const stream = new EventSource(presenceStreamPath(sessionId));
    stream.addEventListener('refresh', refresh);
    stream.addEventListener('open', refresh);
    const interval = setInterval(heartbeat, SESSION_HEARTBEAT_MS);
    window.addEventListener('focus', heartbeat);
    window.addEventListener('pageshow', heartbeat);
    window.addEventListener('pagehide', leave);
    heartbeat();
    return () => {
      open = false;
      clearInterval(interval);
      window.removeEventListener('focus', heartbeat);
      window.removeEventListener('pageshow', heartbeat);
      window.removeEventListener('pagehide', leave);
      stream.close();
      leave();
    };
  }, [sessionId, enabled, available, client]);

  const { asOf, lease } = result.data ?? {};
  useEffect(() => {
    if (asOf === undefined || lease?.active !== true) return;
    const delay = Math.max(50, Date.parse(lease.expiresAt) - Date.parse(asOf));
    const timer = setTimeout(() => {
      void client.invalidateQueries({ queryKey: sessionPresenceQuery(sessionId).queryKey });
    }, delay);
    return () => {
      clearTimeout(timer);
    };
  }, [asOf, lease, client, sessionId]);

  return result;
}
