import type { AuthorizationAction } from '@app/protocol';
import { createContext, useContext } from 'react';

/** Session controls use the access rules of the session's project. */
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
