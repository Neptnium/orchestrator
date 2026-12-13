import { randomUUID } from 'node:crypto';
import { emailDomain, type SsoLoginErrorCode } from '@app/protocol';
import { sql } from 'kysely';
import { insertLoginSession } from '../auth/auth.service.js';
import type { Tx } from '../db/database.js';

/** Sign-in refusal with a safe error code for the login page. */
export class SsoLoginRefusal extends Error {
  constructor(
    readonly code: SsoLoginErrorCode,
    detail: string,
  ) {
    super(detail);
    this.name = 'SsoLoginRefusal';
  }
}

/** A verified SSO identity and the provider policy used to link its account. */
export interface VerifiedSsoIdentity {
  table: 'sso_identities' | 'saml_identities';
  providerId: string;
  subject: string;
  email: string;
  authoritative: boolean;
  allowedDomains: string[];
  ttl: number;
  organizationId?: string;
  provision: (tx: Tx, user: { id: string; email: string }) => Promise<void>;
}

/**
 * Serializes linking and opens a session for a verified OIDC or SAML identity.
 * @param tx - Login transaction, with the current provider locked.
 * @param identity - Provider's subject and verified attributes.
 * @returns The account, how it was linked, and its session.
 * @throws SsoLoginRefusal when account linking or login is refused.
 */
export async function signInIdentity(tx: Tx, identity: VerifiedSsoIdentity) {
  const { table, providerId, subject, email, organizationId } = identity;
  // A subject may appear simultaneously with two different email values.
  await sql`select pg_advisory_xact_lock(hashtextextended(${`orch.sso.subject.${providerId}.${subject}`}, 0))`.execute(
    tx,
  );
  await sql`select pg_advisory_xact_lock(hashtextextended(${`orch.sso.email.${email}`}, 0))`.execute(
    tx,
  );
  const linked = await tx
    .selectFrom(table)
    .select('user_id')
    .where('provider_id', '=', providerId)
    .where('subject', '=', subject)
    .executeTakeFirst();
  if (linked === undefined && !identity.authoritative) {
    throw new SsoLoginRefusal(
      'email_not_authoritative',
      'The provider is not authoritative for the email',
    );
  }
  const accounts = tx
    .selectFrom('users')
    .select(['id', 'email', 'disabled_at', 'instance_admin'])
    .forUpdate();
  const existing = await (
    linked === undefined
      ? accounts.where('email', '=', email)
      : accounts.where('id', '=', linked.user_id)
  ).executeTakeFirst();
  if (linked !== undefined && existing === undefined) {
    throw new SsoLoginRefusal('denied', 'The linked account no longer exists');
  }
  if (existing === undefined && !identity.allowedDomains.includes(emailDomain(email))) {
    throw new SsoLoginRefusal(
      'domain_not_allowed',
      'The provider cannot provision this email domain',
    );
  }

  let how: 'linked' | 'link_created' | 'created';
  let user: { id: string; email: string };
  if (existing !== undefined) {
    if (existing.disabled_at !== null)
      throw new SsoLoginRefusal('denied', 'The account is disabled');
    if (organizationId !== undefined) {
      const member = await tx
        .selectFrom('organization_members')
        .select('role')
        .where('organization_id', '=', organizationId)
        .where('user_id', '=', existing.id)
        .executeTakeFirst();
      if (member === undefined || existing.instance_admin) {
        throw new SsoLoginRefusal('denied', 'The account cannot use this organization provider');
      }
    }
    user = { id: existing.id, email: existing.email };
    if (linked !== undefined) {
      await tx
        .updateTable(table)
        .set({ email, last_login_at: sql<Date>`now()` })
        .where('provider_id', '=', providerId)
        .where('subject', '=', subject)
        .execute();
      how = 'linked';
    } else {
      const other = await tx
        .selectFrom(table)
        .select('subject')
        .where('provider_id', '=', providerId)
        .where('user_id', '=', existing.id)
        .executeTakeFirst();
      if (other !== undefined) {
        throw new SsoLoginRefusal(
          'identity_conflict',
          'The account is linked to another subject of this provider',
        );
      }
      how = 'link_created';
    }
  } else {
    user = { id: randomUUID(), email };
    await tx
      .insertInto('users')
      .values({ ...user, password_hash: null })
      .execute();
    await identity.provision(tx, user);
    how = 'created';
  }
  if (linked === undefined) {
    await tx
      .insertInto(table)
      .values({ provider_id: providerId, subject, user_id: user.id, email })
      .execute();
  }
  if (organizationId !== undefined) {
    await tx
      .updateTable('users')
      .set({ current_organization_id: organizationId })
      .where('id', '=', user.id)
      .execute();
  }
  return { user, how, session: await insertLoginSession(tx, user.id, identity.ttl) };
}
