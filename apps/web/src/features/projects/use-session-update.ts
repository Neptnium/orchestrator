import type { SessionDetail, SessionSummary, UpdateSessionRequest } from '@app/protocol';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { updateSession } from './api';
import { isStaleAnswer, sessionScope, upsertActiveSession } from './project-stream';
import { projectKeys } from './queries';
import { useProjectStreamHub } from './use-project-stream';

/** No archived-session versions: a polled list knows only its rows. */
const NOTHING_GONE: ReadonlyMap<string, number> = new Map();

/**
 * Drops the sandbox of a session detail.
 *
 * @param detail - The session as `PATCH` returns it.
 * @returns Its summary.
 */
function summaryOf(detail: SessionDetail): SessionSummary {
  const { sandbox: _sandbox, ...summary } = detail;
  return summary;
}

/**
 * Changes a session's pin, archive state or title (`PATCH /api/sessions/:id`)
 * and shows the answer at once: in its scope's stream, in its scope's polled
 * list, and in the archived list, unless what they hold is newer (another
 * client changed it meanwhile). The stream's own frame follows within a
 * second and agrees.
 *
 * @param sessionId - Session to change.
 * @returns The mutation; call `mutate({ pinned })`, `mutate({ archived })`...
 */
export function useSessionUpdate(sessionId: string) {
  const queryClient = useQueryClient();
  const hub = useProjectStreamHub();
  return useMutation({
    mutationFn: async (request: UpdateSessionRequest) => {
      // Snapshots after this point know of changes made meanwhile elsewhere.
      const since = hub.mark();
      return { detail: await updateSession(sessionId, request), since };
    },
    onSuccess: ({ detail, since }, request) => {
      const summary = summaryOf(detail);
      const scope = sessionScope(summary);
      hub.applySession(summary, since);
      queryClient.setQueryData<readonly SessionSummary[]>(projectKeys.sessions(scope), (list) =>
        list === undefined || isStaleAnswer(list, NOTHING_GONE, summary)
          ? list
          : upsertActiveSession(list, summary),
      );
      if (request.archived !== undefined) {
        const queryKey = projectKeys.archived(scope);
        if (!request.archived) {
          queryClient.setQueryData<readonly SessionSummary[]>(queryKey, (list) =>
            list?.filter(
              (entry) => entry.id !== summary.id || isStaleAnswer([entry], NOTHING_GONE, summary),
            ),
          );
        }
        void queryClient.invalidateQueries({ queryKey });
      }
    },
  });
}
