import {
  SESSION_SCOPED_READ_ACTIONS,
  type AuthorizationAction,
  type SessionDetail,
  type SessionSummary,
  type SessionWriteDeniedReason,
} from '@app/protocol';
import { createContext, useContext } from 'react';

const writeActions: ReadonlySet<AuthorizationAction> = new Set([
  'session.prompt',
  'session.manage',
  'session.approve_permission',
  'session.browser.control',
  'session.preview',
]);

const writeDeniedMessages: Record<SessionWriteDeniedReason, string> = {
  not_collaborator: 'Only the owner and invited people can write in this session',
  handoff_pending: 'Prompts are paused during the handoff.',
};

/**
 * Applies server-projected access to session controls.
 * @param session - Current session snapshot, when loaded.
 * @param projectAccess - Access check for project members and older session snapshots.
 * @returns The action check used by the session page.
 */
export function sessionAccess(
  session: (SessionSummary & Pick<SessionDetail, 'people'>) | undefined,
  projectAccess: (action: AuthorizationAction) => string | null,
) {
  return (action: AuthorizationAction): string | null => {
    const scopedRead = session?.people?.readAccess;
    if (scopedRead !== undefined && SESSION_SCOPED_READ_ACTIONS.some((read) => read === action)) {
      return scopedRead.some((read) => read === action)
        ? null
        : 'Member access or higher is required.';
    }
    if (!writeActions.has(action) || session?.canWrite === undefined) return projectAccess(action);
    if (session.writeDeniedReason === 'handoff_pending' && action !== 'session.prompt') return null;
    return session.canWrite
      ? null
      : writeDeniedMessages[session.writeDeniedReason ?? 'not_collaborator'];
  };
}

/** Session controls use the server-projected access of the current session. */
export const SessionAccessContext = createContext<(action: AuthorizationAction) => string | null>(
  () => null,
);

/**
 * Returns the current session's permission check and any denial explanation.
 *
 * @returns A permission check returning a refusal reason or null.
 */
export function useSessionAccess() {
  return useContext(SessionAccessContext);
}
