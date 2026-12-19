/** An agent rejected an expired, revoked or invalid credential. */
export const AGENT_AUTH_EXPIRED = 'agent_auth_expired';

/** An agent reported that it needs a sign-in or has no credential. */
export const AGENT_AUTH_MISSING = 'agent_auth_missing';

/** The runner could not start because no account credential was configured. */
export const AGENT_CREDENTIAL_MISSING = 'agent_credential_missing';

/**
 * Whether an agent error identifies a credential failure.
 * @param code - Code from the persisted agent error.
 * @returns Whether reconnecting the account may resolve the failure.
 */
export function isAgentAuthError(code: string | null): boolean {
  return (
    code === AGENT_AUTH_EXPIRED || code === AGENT_AUTH_MISSING || code === AGENT_CREDENTIAL_MISSING
  );
}
