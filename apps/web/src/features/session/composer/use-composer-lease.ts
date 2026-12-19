import { ComposerLeasedApiErrorSchema } from '@app/protocol';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { ApiRequestError, errorMessage } from '../../../lib/http';
import { claimComposerLease, releaseComposerLease, sessionPresenceQuery } from '../presence/api';

const RENEW_INTERVAL_MS = 10_000;

/**
 * Claims a shared composer on the first input, renews while typing and releases on clear or send.
 * @param sessionId - Session containing the composer.
 * @param viewerId - Signed-in writer.
 * @param enabled - Whether the live session accepts commands.
 * @param multipleWriters - The session detail's writer hint while presence loads.
 * @param draft - The visible message draft.
 * @returns Lease state, explicit takeover, and send admission.
 */
export function useComposerLease(
  sessionId: string,
  viewerId: string | undefined,
  enabled: boolean,
  multipleWriters: boolean,
  draft: string,
) {
  const client = useQueryClient();
  const query = sessionPresenceQuery(sessionId);
  const presence = useQuery({ ...query, enabled });
  const snapshot = presence.isError ? undefined : presence.data;
  const shared = enabled && (snapshot?.sharedComposer ?? multipleWriters);
  const lease = snapshot?.lease;
  const blocked = shared && lease?.active === true && lease.userId !== viewerId;
  const sequence = useRef<Promise<void>>(Promise.resolve());
  const pending = useRef<Promise<void> | null>(null);
  const tried = useRef(false);
  const renewAt = useRef(0);
  const [notice, setNotice] = useState<string | null>(null);
  const [takingOver, setTakingOver] = useState(false);

  const refreshOnConflict = (error: unknown) => {
    if (
      error instanceof ApiRequestError &&
      ComposerLeasedApiErrorSchema.safeParse(error.body).success
    ) {
      void client.invalidateQueries({ queryKey: query.queryKey });
    }
  };

  const claim = (takeover = false): Promise<void> => {
    if (!shared) return Promise.resolve();
    if (!takeover && pending.current !== null) return pending.current;
    if (!takeover && Date.now() < renewAt.current) return Promise.resolve();
    tried.current = true;
    const command = sequence.current.then(async () => {
      const current = await claimComposerLease(sessionId, takeover);
      client.setQueryData(query.queryKey, current);
      if (pending.current === command) renewAt.current = Date.now() + RENEW_INTERVAL_MS;
      setNotice(null);
    });
    sequence.current = command.catch(() => undefined);
    pending.current = command;
    void command.then(
      () => {
        if (pending.current === command) pending.current = null;
      },
      (error: unknown) => {
        if (pending.current === command) pending.current = null;
        refreshOnConflict(error);
        setNotice(errorMessage(error));
      },
    );
    return command;
  };

  const onDraft = useEffectEvent((value: string) => {
    if (value !== '') {
      if (!blocked) void claim().catch(() => undefined);
      return;
    }
    if (!tried.current) return;
    tried.current = false;
    pending.current = null;
    renewAt.current = 0;
    sequence.current = sequence.current
      .then(async () => {
        await releaseComposerLease(sessionId);
        await client.invalidateQueries({ queryKey: query.queryKey });
      })
      .catch(() => undefined);
  });

  useEffect(() => {
    onDraft(draft);
  }, [draft, shared]);

  useEffect(() => {
    return () => {
      if (tried.current) {
        void sequence.current.then(() => releaseComposerLease(sessionId)).catch(() => undefined);
      }
    };
  }, [sessionId]);

  const takeOver = () => {
    setTakingOver(true);
    void claim(true)
      .catch(() => undefined)
      .finally(() => {
        setTakingOver(false);
      });
  };

  return {
    lease,
    shared,
    blocked,
    canTakeOver: snapshot?.canTakeOver === true && enabled,
    notice,
    takingOver,
    takeOver,
    beforeSend: () => claim(),
    refreshOnConflict,
  };
}
