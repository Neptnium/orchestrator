import type { Tx } from '../db/database.js';

/** Injection token of the {@link SsoUserProvisioning} the server uses. */
export const SSO_USER_PROVISIONING = Symbol('SSO_USER_PROVISIONING');

/** An account a sign-in just created. */
export interface ProvisionedSsoUser {
  /** The new account's id. */
  id: string;
  /** Its email (lower-cased), as the provider verified it. */
  email: string;
}

/** The provider whose sign-in created an account. */
export interface ProvisioningSsoProvider {
  /** Provider id. */
  id: string;
  /** Provider slug. */
  slug: string;
}

/**
 * What happens to an account a sign-in creates just in time, beyond the
 * account and its link.
 *
 * @remarks
 * The hook for organizations (task E1, built in parallel): the default
 * organization's membership of a new user belongs here. It runs in the
 * transaction that creates the account and its link, so a failure rolls
 * the account back and the sign-in fails (`internal`). Accounts that already
 * exist and are only linked do not go through it. E1 binds its own
 * implementation to {@link SSO_USER_PROVISIONING} in `app.module.ts`.
 */
export interface SsoUserProvisioning {
  /**
   * Completes a new account.
   *
   * @param tx - The transaction that created it.
   * @param user - The account.
   * @param provider - The provider of the sign-in.
   * @returns Resolves once done.
   */
  userCreated(tx: Tx, user: ProvisionedSsoUser, provider: ProvisioningSsoProvider): Promise<void>;
}

/**
 * The provisioning of a server without organizations: nothing beyond the
 * account and its link.
 */
export class NoOrganizationProvisioning implements SsoUserProvisioning {
  /**
   * Does nothing.
   *
   * @returns A resolved promise.
   */
  userCreated(): Promise<void> {
    return Promise.resolve();
  }
}
