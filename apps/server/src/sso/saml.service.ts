import { Inject, Injectable } from '@nestjs/common';
import { SAML_AUTH_PATH, type SsoLoginErrorCode } from '@app/protocol';
import { SAML, ValidateInResponseTo } from '@node-saml/node-saml';
import { sql, type Selectable } from 'kysely';
import {
  ANONYMOUS_ACTOR,
  repeatableRefusal,
  userActor,
  type AuditOrigin,
} from '../audit/audit-record.js';
import { AuditService } from '../audit/audit.service.js';
import { consumeAuthAttempt } from '../auth/auth.service.js';
import { apiError } from '../common/api-error.js';
import { hashToken, randomToken } from '../common/crypto.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DATABASE, type Db } from '../db/database.js';
import type { SamlProvidersTable } from '../db/schema.js';
import { readMe } from '../organizations/organization-store.js';
import { SSO_USER_PROVISIONING, type SsoUserProvisioning } from './sso-user-provisioning.js';
import { isRandomValue, type SsoCallbackResult } from './sso-login.service.js';
import { signInIdentity, SsoLoginRefusal } from './sso-identity.js';
import { SAML_CLOCK_SKEW_MS, SAML_TTL_MS, samlIdentity } from './saml-assertion.js';

/** Selected SAML provider settings and pinned metadata. */
export type SamlProviderRow = Selectable<SamlProvidersTable>;

/**
 * Builds the callback and entity ID advertised to the identity provider.
 * @param origin - Browser-facing origin.
 * @param slug - Provider URL slug.
 * @returns The provider's distinct ACS URL, also used as its SP entity ID.
 */
export function samlCallbackUrl(origin: string, slug: string): string {
  return `${origin}${SAML_AUTH_PATH}/${slug}/callback`;
}

function saml(provider: SamlProviderRow, callbackUrl: string, requestId: string, issuedAt: Date) {
  const lookup = (key: string | null) =>
    Promise.resolve(key === requestId ? issuedAt.toISOString() : null);
  return new SAML({
    issuer: callbackUrl,
    audience: callbackUrl,
    callbackUrl,
    idpIssuer: provider.issuer,
    idpCert: provider.certificates,
    entryPoint: provider.entry_point,
    wantAssertionsSigned: true,
    wantAuthnResponseSigned: false,
    // The assertion ID is claimed with account linking and login-session creation.
    rejectReplayedAssertions: false,
    validateInResponseTo: ValidateInResponseTo.always,
    requestIdExpirationPeriodMs: SAML_TTL_MS,
    acceptedClockSkewMs: SAML_CLOCK_SKEW_MS,
    maxAssertionAgeMs: SAML_TTL_MS,
    identifierFormat: null,
    disableRequestedAuthnContext: true,
    generateUniqueId: () => requestId,
    // Postgres atomically consumes the flow before validation. Only that request ID is visible here.
    cacheProvider: {
      saveAsync: () =>
        Promise.resolve({ createdAt: issuedAt.getTime(), value: issuedAt.toISOString() }),
      getAsync: lookup,
      removeAsync: lookup,
      consumeAsync: lookup,
    },
  });
}

/** Starts and finishes SP-initiated SAML login across server instances. */
@Injectable()
export class SamlService {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(SSO_USER_PROVISIONING) private readonly provisioning: SsoUserProvisioning,
  ) {}

  /**
   * Persists a browser-bound request and builds the IdP redirect.
   * @param input - Provider, browser binding, return path and start quota key.
   * @returns The authorization URL and binding cookie value.
   */
  async start(input: {
    slug: string;
    origin: string;
    browserToken?: string;
    redirectPath: string;
    addressKey: string;
  }) {
    const provider = await this.provider(input.slug);
    if (!provider) throw apiError(404, 'No such SAML identity provider');
    await consumeAuthAttempt(this.db, hashToken(`sso-start:${input.addressKey}`), {
      limit: 10,
      message: 'Too many sign-ins started. Wait a minute, then try again.',
    });
    const callbackUrl = samlCallbackUrl(input.origin, provider.slug);
    const browserToken = isRandomValue(input.browserToken) ? input.browserToken : randomToken();
    const relayState = randomToken();
    const requestId = `_${randomToken()}`;
    const now = new Date();
    const authorizationUrl = await saml(provider, callbackUrl, requestId, now).getAuthorizeUrlAsync(
      relayState,
      {},
    );
    await this.db.transaction().execute(async (tx) => {
      await tx
        .deleteFrom('saml_flows')
        .where('expires_at', '<=', sql<Date>`now()`)
        .execute();
      await tx
        .deleteFrom('saml_assertions')
        .where('expires_at', '<=', sql<Date>`now()`)
        .execute();
      await tx
        .insertInto('saml_flows')
        .values({
          provider_id: provider.id,
          provider_revision: provider.revision,
          request_id: requestId,
          state_hash: hashToken(relayState),
          browser_hash: hashToken(browserToken),
          callback_url: callbackUrl,
          redirect_path: input.redirectPath,
          issued_at: now,
          expires_at: new Date(now.getTime() + SAML_TTL_MS),
        })
        .execute();
    });
    return { authorizationUrl, browserToken };
  }

  /**
   * Consumes and validates a SAML form before admitting the verified identity.
   * @param input - SAML form, flow binding and audit context.
   * @returns The session or a safe refusal code.
   */
  async callback(input: {
    slug: string;
    responseXml: string;
    relayState?: string;
    browserToken?: string;
    origin: string;
    auditOrigin: AuditOrigin;
  }): Promise<SsoCallbackResult> {
    const provider = await this.provider(input.slug);
    const refuse = async (code: SsoLoginErrorCode): Promise<SsoCallbackResult> => {
      await this.audit.record({
        action: 'auth.login',
        actor: ANONYMOUS_ACTOR,
        target: { kind: 'user', id: null },
        organizationId: provider?.organization_id ?? null,
        origin: input.auditOrigin,
        outcome: 'denied',
        metadata: { method: 'saml', providerId: provider?.id, reason: code },
        dedupe: repeatableRefusal(input.auditOrigin, 'saml', provider?.id ?? null, code),
      });
      return { kind: 'error', code };
    };
    if (!provider) return refuse('provider_removed');
    if (!isRandomValue(input.relayState) || !isRandomValue(input.browserToken))
      return refuse('state_invalid');
    const flow = await this.db
      .deleteFrom('saml_flows')
      .where('state_hash', '=', hashToken(input.relayState))
      .where('browser_hash', '=', hashToken(input.browserToken))
      .where('provider_id', '=', provider.id)
      .where('provider_revision', '=', provider.revision)
      .where('callback_url', '=', samlCallbackUrl(input.origin, provider.slug))
      .where('expires_at', '>', sql<Date>`now()`)
      .returningAll()
      .executeTakeFirst();
    if (!flow) return refuse('state_invalid');
    let identity;
    try {
      if (/<!DOCTYPE/i.test(Buffer.from(input.responseXml, 'base64').toString('utf8'))) {
        return await refuse('token_invalid');
      }
      const result = await saml(
        provider,
        flow.callback_url,
        flow.request_id,
        flow.issued_at,
      ).validatePostResponseAsync({ SAMLResponse: input.responseXml });
      const xml = result.profile?.getAssertionXml?.();
      if (result.loggedOut || xml === undefined) return await refuse('token_invalid');
      identity = samlIdentity(xml, {
        now: Date.now(),
        callbackUrl: flow.callback_url,
        requestId: flow.request_id,
        issuer: provider.issuer,
        emailAttribute: provider.email_attribute,
      });
    } catch {
      return refuse('token_invalid');
    }

    try {
      return await this.db.transaction().execute(async (tx) => {
        const current = await tx
          .selectFrom('saml_providers')
          .select('id')
          .where('id', '=', provider.id)
          .where('revision', '=', provider.revision)
          .forShare()
          .executeTakeFirst();
        if (!current)
          throw new SsoLoginRefusal('provider_removed', 'Provider changed during sign-in');
        const assertion = await tx
          .insertInto('saml_assertions')
          .values({
            provider_id: provider.id,
            assertion_hash: hashToken(identity.assertionId),
            expires_at: sql<Date>`now() + interval '6 minutes'`,
          })
          .onConflict((conflict) => conflict.doNothing())
          .returning('provider_id')
          .executeTakeFirst();
        if (!assertion) throw new SsoLoginRefusal('state_used', 'Assertion already used');
        const organizationId = provider.organization_id ?? undefined;
        const signedIn = await signInIdentity(tx, {
          table: 'saml_identities',
          providerId: provider.id,
          ...identity,
          organizationId,
          authoritative: true,
          allowedDomains: provider.allowed_domains,
          ttl: this.config.sessionTtlHours,
          provision: async (db, user) => {
            if (organizationId === undefined)
              return this.provisioning.userCreated(db, user, provider);
            await db
              .updateTable('organization_members')
              .set({ role: 'member' })
              .where('organization_id', '=', organizationId)
              .where('user_id', '=', user.id)
              .returning('user_id')
              .executeTakeFirstOrThrow();
          },
        });
        const user = await readMe(tx, { userId: signedIn.user.id });
        if (user === null) throw new Error('Sign-in account disappeared');
        await this.audit.recordIn(tx, {
          action: 'auth.login',
          actor: userActor(user),
          target: { kind: 'user', id: user.id },
          organizationId: provider.organization_id,
          origin: input.auditOrigin,
          outcome: 'success',
          metadata: { method: 'saml', providerId: provider.id, account: signedIn.how },
        });
        return { kind: 'ok', user, session: signedIn.session, redirectPath: flow.redirect_path };
      });
    } catch (error) {
      if (error instanceof SsoLoginRefusal) return refuse(error.code);
      throw error;
    }
  }

  private provider(slug: string) {
    return this.db
      .selectFrom('saml_providers')
      .selectAll()
      .where('slug', '=', slug)
      .executeTakeFirst();
  }
}
