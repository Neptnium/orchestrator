import type { SessionAutomation, SessionDetail, SessionSummary } from '@app/protocol';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { errorMessage } from '../../../../lib/http';
import { sessionKeys } from '../../queries';
import { updateAutomation } from './api';

/** A toggle of the Info panel's "Session controls". */
export type AutomationKey = keyof Pick<
  SessionAutomation,
  'fixCiFailures' | 'fixReviewComments' | 'archiveOnMerge'
>;

/** Value of {@link useAutomationToggle}. */
export interface AutomationToggle {
  /** What the switch shows: the value being saved, else the session's. */
  checked: boolean;
  /** True while the change is being saved. */
  pending: boolean;
  /** Why the last change did not stick, or null. */
  problem: string | null;
  /** Asks for a new value. */
  change: (value: boolean) => void;
}

/**
 * One automation toggle of a session, changed with `PATCH /api/sessions/:id`.
 *
 * @remarks
 * Optimistic: the switch shows the new value while the request runs. On an
 * error it shows the session's value again (nothing was written to the cache)
 * with the reason. The answer replaces the session in the cache; when it
 * still has the old value (a server that does not apply automation yet
 * ignores the field), the switch shows the server's value and says so.
 *
 * @param session - The session.
 * @param key - The toggle.
 * @returns The switch's state and its change function.
 */
export function useAutomationToggle(session: SessionDetail, key: AutomationKey): AutomationToggle {
  const queryClient = useQueryClient();
  const [problem, setProblem] = useState<string | null>(null);
  const mutation = useMutation({
    mutationFn: (value: boolean) => updateAutomation(session.id, { [key]: value }),
    onMutate: () => {
      setProblem(null);
    },
    onSuccess: (detail, value) => {
      queryClient.setQueryData(sessionKeys.session(detail.id), detail);
      const { sandbox: _sandbox, ...summary } = detail;
      queryClient.setQueryData<SessionSummary[]>(sessionKeys.sessions, (list) =>
        list?.map((entry) => (entry.id === summary.id ? summary : entry)),
      );
      if (detail.automation[key] !== value) {
        setProblem('Not saved: the server kept the previous setting.');
      }
    },
    onError: (error) => {
      setProblem(`Not saved: ${errorMessage(error)}`);
    },
  });
  return {
    checked: mutation.isPending ? mutation.variables : session.automation[key],
    pending: mutation.isPending,
    problem,
    change: (value) => {
      mutation.mutate(value);
    },
  };
}
