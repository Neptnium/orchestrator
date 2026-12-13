import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import {
  emailDomain,
  type Me,
  SSO_FLOW_TTL_MS,
  ssoCallbackPath,
  type SsoLoginErrorCode,
} from '@app/protocol';
import { sql } from 'kysely';
import { apiError } from '../common/api-error.js';
import { hashToken } from '../common/crypto.js';
import { JsonLogger, LOGGER } from '../common/logger.js';
import { secrets } from '../common/secrets.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DATABASE, type Db, type Tx } from '../db/database.js';
import {
  type EnvironmentKeys,
  openFor,
  SealedValueError,
  sealFor,
} from '../environment/environment-cipher.js';
import {
  AuthService,
  consumeAuthAttempt,
  insertLoginSession,
  type OpenedLoginSession,
  pruneLoginSessions,
} from '../auth/auth.service.js';
import {
  emailOf,
  isAuthoritativeEmail,
  OidcClient,
  OidcError,
  type OidcMetadata,
  sha256,
} from './oidc-client.js';
import {
  pruneSsoFlows,
  type SsoProviderRow,
  SsoProvidersService,
} from './sso-providers.service.js';
import { SSO_USER_PROVISIONING, type SsoUserProvisioning } from './sso-user-provisioning.js';

/** Sign-ins one client address (or IPv6 /64) may start per minute. */
const START_ATTEMPT_LIMIT = 10;

/** Pattern of a `state`, a `nonce` or a browser binding: 256 random bits in base64url. */
const RANDOM_VALUE_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/**
 * Returns 256 random bits in base64url (43 characters).
 *
 * @returns The value.
 */
function randomValue(): string {
  return randomBytes(32).toString('base64url');
}

/**
 * Tells whether a text has the shape of a `state`, a `nonce` or a browser
 * binding: 256 random bits in base64url (43 characters).
 *
 * @param text - Any text, or undefined.
 * @returns True when it has the shape.
 */
export function isRandomValue(text: string | undefined): text is string {
  return text !== undefined && RANDOM_VALUE_PATTERN.test(text);
}

/**
 * Builds the additional authenticated data of a sign-in's PKCE verifier,
 * bound to that sign-in's row.
 *
 * @param stateHash - SHA-256 of the state.
 * @returns `flow:<state hash>\0verifier`.
 */
function verifierData(stateHash: Buffer): string {
  return `flow:${stateHash.toString('hex')}\0verifier`;
}

/** What starting a sign-in gives the controller. */
export interface StartedSsoLogin {
  /** Where to send the browser. */
  authorizationUrl: string;
  /** The value of the browser's binding cookie (the one it sent, or a new one). */
  browserToken: string;
}

/** What a provider's callback carries, as far as the server reads it. */
export interface SsoCallbackQuery {
  /** The authorization code. */
  code?: string;
  /** The state the sign-in sent. */
  state?: string;
  /** The provider's error (`access_denied`…). */
  error?: string;
  /** The issuer (RFC 9207), when the provider adds it. */
  iss?: string;
}

/** What a callback gives the controller. */
export type SsoCallbackResult =
  | {
      kind: 'ok';
      /** The account. */
      user: Me;
      /** The new login session. */
      session: OpenedLoginSession;
      /** Where to send the browser: a same-site path. */
      redirectPath: string;
    }
  | { kind: 'error'; code: SsoLoginErrorCode };

/** A sign-in consumed by its callback. */
interface ConsumedFlow {
  nonceHash: Buffer;
  verifier: string;
  redirectUri: string;
  redirectPath: string;
}

/** A refused sign-in: its code for the login page, and a detail for the log only. */
class SsoLoginRefusal extends Error {
  /**
   * Builds the refusal.
   *
   * @param code - What the login page says.
   * @param detail - What the log says (free of secrets).
   */
  constructor(
    readonly code: SsoLoginErrorCode,
    detail: string,
  ) {
    super(detail);
    this.name = 'SsoLoginRefusal';
  }
}

/**
 * Signing in with an identity provider: starting a sign-in, and its callback.
 *
 * @remarks
 * A sign-in is a row of `sso_flows`, created at start with the SHA-256 of
 * its `state`, of its `nonce` and of the browser's binding cookie, and its
 * PKCE verifier sealed. The callback consumes it in a short transaction
 * before the provider is asked anything (single use: a replay reads
 * `state_used`), and only from the browser that started it (the binding
 * cookie, so a callback URL handed to someone else does not log them in:
 * login CSRF). Then, outside any transaction: the code exchange, the ID
 * token validation, and the email (from the ID token, else from userinfo).
 * Last, one transaction finds the account (by link, else by email, else
 * creates one when the email's domain is allowed) and opens a login session
 * exactly like a password login.
 */
@Injectable()
export class SsoLoginService {
  private readonly logger: JsonLogger;

  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(OidcClient) private readonly oidc: OidcClient,
    @Inject(SsoProvidersService) private readonly providers: SsoProvidersService,
    @Inject(AuthService) private readonly auth: AuthService,
    @Inject(SSO_USER_PROVISIONING) private readonly provisioning: SsoUserProvisioning,
    @Inject(LOGGER) logger: JsonLogger,
  ) {
    this.logger = logger.child('sso');
  }

  /**
   * Starts a sign-in with a provider.
   *
   * @param input - The provider's slug, the path to open afterwards, the
   *   client's throttling key, the server's browser-facing origin, and the
   *   browser's binding cookie when it sent one.
   * @returns The authorization URL and the binding cookie's value.
   * @throws HttpException 404 for an unknown provider, 409 without an
   *   encryption key, 502 when the provider's discovery fails.
   * @throws LoginThrottledException (429) past the address's quota.
   */
  async start(input: {
    slug: string;
    redirectPath: string;
    addressKey: string;
    origin: string;
    browserToken: string | undefined;
  }): Promise<StartedSsoLogin> {
    const provider = await this.providers.bySlug(input.slug);
    if (provider === null) {
      throw apiError(HttpStatus.NOT_FOUND, 'No such identity provider');
    }
    await consumeAuthAttempt(this.db, hashToken(`sso-start:${input.addressKey}`), {
      limit: START_ATTEMPT_LIMIT,
      message: 'Too many sign-ins started. Wait a minute, then try again.',
    });
    const key = this.config.environmentKeys.current;
    if (key === null) {
      throw apiError(
        HttpStatus.CONFLICT,
        'The server has no ORCH_ENVIRONMENT_KEY, so it cannot start a sign-in',
      );
    }
    let metadata: OidcMetadata;
    try {
      metadata = await this.oidc.discover(provider.issuer);
    } catch (error) {
      if (!(error instanceof OidcError)) throw error;
      this.logger.warn('sso sign-in could not start', {
        provider: provider.slug,
        detail: error.message,
      });
      throw apiError(
        HttpStatus.BAD_GATEWAY,
        `${provider.display_name} could not be reached. Try again in a moment.`,
      );
    }
    const browserToken = isRandomValue(input.browserToken) ? input.browserToken : randomValue();
    const state = randomValue();
    const nonce = randomValue();
    const verifier = randomValue();
    const stateHash = sha256(state);
    const sealed = sealFor('sso', key, verifierData(stateHash), verifier);
    const redirectUri = `${input.origin}${ssoCallbackPath(provider.slug)}`;
    const flow = await this.db
      .insertInto('sso_flows')
      .values({
        state_hash: stateHash,
        provider_id: provider.id,
        browser_hash: sha256(browserToken),
        nonce_hash: sha256(nonce),
        verifier_sealed: sealed.sealed,
        verifier_key_id: sealed.keyId,
        redirect_uri: redirectUri,
        redirect_path: input.redirectPath,
        expires_at: sql<Date>`now() + make_interval(secs => ${SSO_FLOW_TTL_MS / 1000})`,
      })
      .returning('expires_at')
      .executeTakeFirstOrThrow();
    // Redacted while the sign-in can use it, not for the life of the process.
    secrets.addExpiring(verifier, flow.expires_at);
    await pruneSsoFlows(this.db);
    const authorizationUrl = this.oidc.authorizationUrl(metadata, {
      clientId: provider.client_id,
      redirectUri,
      state,
      nonce,
      codeChallenge: createHash('sha256').update(verifier, 'ascii').digest('base64url'),
    });
    return { authorizationUrl, browserToken };
  }

  /**
   * Completes a sign-in from the provider's callback.
   *
   * @param slug - The provider's slug, from the callback's path.
   * @param query - The callback's query.
   * @param browserToken - The browser's binding cookie, if it sent one.
   * @returns The account and its new login session, or why it failed.
   */
  async callback(
    slug: string,
    query: SsoCallbackQuery,
    browserToken: string | undefined,
  ): Promise<SsoCallbackResult> {
    const provider = await this.providers.bySlug(slug);
    if (provider === null) {
      this.logger.warn('sso sign-in refused', { provider: slug, reason: 'provider_removed' });
      return { kind: 'error', code: 'provider_removed' };
    }
    try {
      return await this.complete(provider, query, browserToken);
    } catch (error) {
      if (error instanceof SsoLoginRefusal) {
        this.logger.warn('sso sign-in refused', {
          provider: provider.slug,
          reason: error.code,
          detail: error.message,
        });
        return { kind: 'error', code: error.code };
      }
      this.logger.error('sso sign-in failed', {
        provider: provider.slug,
        error: error instanceof Error ? error.message : String(error),
      });
      return { kind: 'error', code: 'internal' };
    }
  }

  /**
   * Runs a callback's steps; each refusal throws a {@link SsoLoginRefusal}.
   *
   * @param provider - The provider of the callback's path.
   * @param query - The callback's query.
   * @param browserToken - The browser's binding cookie.
   * @returns The account and its session.
   */
  private async complete(
    provider: SsoProviderRow,
    query: SsoCallbackQuery,
    browserToken: string | undefined,
  ): Promise<SsoCallbackResult> {
    const flow = await this.consume(provider.id, query.state, browserToken);
    if (query.error !== undefined) {
      throw new SsoLoginRefusal(
        query.error === 'access_denied' ? 'denied' : 'provider_error',
        `the provider answered ${query.error.slice(0, 100)}`,
      );
    }
    if (query.code === undefined || query.code === '') {
      throw new SsoLoginRefusal('provider_error', 'the callback has no code');
    }
    const metadata = await this.metadataOf(provider);
    if (
      (query.iss !== undefined && query.iss !== metadata.issuer) ||
      (query.iss === undefined && metadata.issuerInCallback)
    ) {
      throw new SsoLoginRefusal('token_invalid', 'the callback names another issuer (iss)');
    }
    let clientSecret: string;
    try {
      clientSecret = this.providers.clientSecret(provider);
    } catch (error) {
      if (!(error instanceof SealedValueError)) throw error;
      throw new SsoLoginRefusal('internal', 'the client secret cannot be opened: enter it again');
    }
    const tokens = await this.oidcStep(() =>
      this.oidc.exchangeCode(
        metadata,
        { clientId: provider.client_id, clientSecret },
        { code: query.code ?? '', redirectUri: flow.redirectUri, verifier: flow.verifier },
      ),
    );
    const claims = await this.oidcStep(() =>
      this.oidc.verifyIdToken(metadata, tokens.idToken, {
        clientId: provider.client_id,
        nonceHash: flow.nonceHash,
      }),
    );
    const subject = claims.sub ?? '';
    let identity = emailOf(claims);
    if ((identity.email === null || !identity.verified) && tokens.accessToken !== null) {
      const accessToken = tokens.accessToken;
      const extra = await this.oidcStep(() => this.oidc.userinfo(metadata, accessToken, subject));
      if (extra !== null) {
        const fromUserinfo = emailOf(extra);
        // Keep the ID token's address when it has one; the endpoint only fills gaps.
        if (identity.email === null || identity.email === fromUserinfo.email) {
          identity = fromUserinfo.email === null ? identity : fromUserinfo;
        }
      }
    }
    if (identity.email === null) {
      throw new SsoLoginRefusal('email_missing', 'the provider gave no email address');
    }
    if (!identity.verified) {
      throw new SsoLoginRefusal('email_unverified', 'the provider does not vouch for the email');
    }
    const email = identity.email;
    const authoritative = isAuthoritativeEmail(provider.email_authority, email, claims);
    const signedIn = await this.db
      .transaction()
      .execute((tx) => this.signIn(tx, provider, subject, email, authoritative));
    await pruneLoginSessions(this.db);
    const admin = await this.auth.isAdmin(signedIn.user.id);
    this.logger.info('sso sign-in', {
      provider: provider.slug,
      userId: signedIn.user.id,
      account: signedIn.how,
    });
    return {
      kind: 'ok',
      user: { ...signedIn.user, admin },
      session: signedIn.session,
      redirectPath: flow.redirectPath,
    };
  }

  /**
   * Consumes a callback's sign-in: single use, bound to the browser that
   * started it, alive, and of this provider.
   *
   * @param providerId - The provider of the callback's path.
   * @param state - The callback's state.
   * @param browserToken - The browser's binding cookie.
   * @returns The sign-in.
   * @throws SsoLoginRefusal `state_invalid`, `state_used` or `state_expired`.
   */
  private async consume(
    providerId: string,
    state: string | undefined,
    browserToken: string | undefined,
  ): Promise<ConsumedFlow> {
    if (!isRandomValue(state)) {
      throw new SsoLoginRefusal('state_invalid', 'no state, or not one the server makes');
    }
    const stateHash = sha256(state);
    const row = await this.db.transaction().execute(async (tx) => {
      const found = await tx
        .selectFrom('sso_flows')
        .selectAll()
        .select(sql<boolean>`expires_at <= now()`.as('expired'))
        .where('state_hash', '=', stateHash)
        .forUpdate()
        .executeTakeFirst();
      if (found?.provider_id !== providerId) {
        throw new SsoLoginRefusal(
          'state_invalid',
          'a state the server never issued for this provider',
        );
      }
      // Another browser than the one that started it: left for that browser.
      if (!isRandomValue(browserToken) || !sha256(browserToken).equals(found.browser_hash)) {
        throw new SsoLoginRefusal('state_invalid', 'the sign-in was started in another browser');
      }
      if (found.used_at !== null) throw new SsoLoginRefusal('state_used', 'the state was used');
      if (found.expired) throw new SsoLoginRefusal('state_expired', 'the state expired');
      await tx
        .updateTable('sso_flows')
        .set({ used_at: sql<Date>`now()` })
        .where('state_hash', '=', stateHash)
        .execute();
      return found;
    });
    let verifier: string;
    try {
      verifier = openVerifier(this.config.environmentKeys, stateHash, row);
    } catch (error) {
      if (!(error instanceof SealedValueError)) throw error;
      throw new SsoLoginRefusal('internal', 'the PKCE verifier cannot be opened (key changed)');
    }
    return {
      nonceHash: row.nonce_hash,
      verifier,
      redirectUri: row.redirect_uri,
      redirectPath: row.redirect_path,
    };
  }

  /**
   * Reads a provider's discovery document for a callback.
   *
   * @param provider - The provider.
   * @returns Its metadata.
   * @throws SsoLoginRefusal `provider_unavailable`.
   */
  private async metadataOf(provider: SsoProviderRow): Promise<OidcMetadata> {
    try {
      return await this.oidc.discover(provider.issuer);
    } catch (error) {
      if (!(error instanceof OidcError)) throw error;
      throw new SsoLoginRefusal('provider_unavailable', error.message);
    }
  }

  /**
   * Runs a call to the provider and turns its failure into a refusal.
   *
   * @param step - The call.
   * @returns What it returns.
   * @throws SsoLoginRefusal `provider_unavailable` or `token_invalid`.
   */
  private async oidcStep<T>(step: () => Promise<T>): Promise<T> {
    try {
      return await step();
    } catch (error) {
      if (!(error instanceof OidcError)) throw error;
      throw new SsoLoginRefusal(
        error.kind === 'unavailable' || error.kind === 'invalid_metadata'
          ? 'provider_unavailable'
          : 'token_invalid',
        error.message,
      );
    }
  }

  /**
   * Finds or creates the account of a verified identity, and opens its
   * login session.
   *
   * @remarks
   * Holds a share lock on the provider's row first, so a removal of the
   * provider is never half-seen (`provider_removed`). Serialized per email
   * address (an advisory lock), so two sign-ins at once (two tabs) create or
   * link one account. In order: the identity's
   * link (whatever its email is now); else the account with this email,
   * linked now unless it is already linked to another identity of this
   * provider; else a new account without a password, when the email's
   * domain is one of the provider's allowed domains. Only the first step
   * works for an address the provider is not authoritative for
   * (`isAuthoritativeEmail`: Google and a third-party address): such an
   * address never finds nor creates an account.
   *
   * @param tx - Transaction.
   * @param provider - The provider.
   * @param subject - The ID token's `sub`.
   * @param email - The verified email, lower-cased.
   * @param authoritative - Whether the provider is authoritative for it.
   * @returns The account, how it was found, and its session.
   * @throws SsoLoginRefusal `email_not_authoritative`, `identity_conflict` or
   *   `domain_not_allowed`.
   */
  private async signIn(
    tx: Tx,
    provider: SsoProviderRow,
    subject: string,
    email: string,
    authoritative: boolean,
  ): Promise<{
    user: { id: string; email: string };
    how: 'linked' | 'link_created' | 'created';
    session: OpenedLoginSession;
  }> {
    // A removal of the provider commits first (and this sign-in ends here), or
    // waits for this transaction (and then removes the link it made). The same
    // holds for a change of its settings: the domains checked below are those
    // of this read, not of the row read before the code exchange.
    const current = await tx
      .selectFrom('sso_providers')
      .select('allowed_domains')
      .where('id', '=', provider.id)
      .forShare()
      .executeTakeFirst();
    if (current === undefined) {
      throw new SsoLoginRefusal('provider_removed', 'the provider was removed during the sign-in');
    }
    await sql`select pg_advisory_xact_lock(hashtextextended(${`orch.sso.email.${email}`}, 0))`.execute(
      tx,
    );
    const ttl = this.config.sessionTtlHours;
    const linked = await tx
      .selectFrom('sso_identities')
      .innerJoin('users', 'users.id', 'sso_identities.user_id')
      .select(['users.id', 'users.email'])
      .where('sso_identities.provider_id', '=', provider.id)
      .where('sso_identities.subject', '=', subject)
      .executeTakeFirst();
    if (linked !== undefined) {
      await tx
        .updateTable('sso_identities')
        .set({ email, last_login_at: sql<Date>`now()` })
        .where('provider_id', '=', provider.id)
        .where('subject', '=', subject)
        .execute();
      return { user: linked, how: 'linked', session: await insertLoginSession(tx, linked.id, ttl) };
    }
    if (!authoritative) {
      throw new SsoLoginRefusal(
        'email_not_authoritative',
        'the provider is not authoritative for this address (Google: neither Gmail nor Workspace)',
      );
    }
    const existing = await tx
      .selectFrom('users')
      .select(['id', 'email'])
      .where('email', '=', email)
      .executeTakeFirst();
    if (existing !== undefined) {
      const other = await tx
        .selectFrom('sso_identities')
        .select('subject')
        .where('user_id', '=', existing.id)
        .where('provider_id', '=', provider.id)
        .executeTakeFirst();
      if (other !== undefined) {
        throw new SsoLoginRefusal(
          'identity_conflict',
          'the account is linked to another subject of this provider',
        );
      }
      await tx
        .insertInto('sso_identities')
        .values({ provider_id: provider.id, subject, user_id: existing.id, email })
        .execute();
      return {
        user: existing,
        how: 'link_created',
        session: await insertLoginSession(tx, existing.id, ttl),
      };
    }
    if (!current.allowed_domains.includes(emailDomain(email))) {
      throw new SsoLoginRefusal(
        'domain_not_allowed',
        `no account has this email and ${emailDomain(email)} is not an allowed domain`,
      );
    }
    const user = { id: randomUUID(), email };
    await tx.insertInto('users').values({ id: user.id, email, password_hash: null }).execute();
    await tx
      .insertInto('sso_identities')
      .values({ provider_id: provider.id, subject, user_id: user.id, email })
      .execute();
    await this.provisioning.userCreated(tx, user, { id: provider.id, slug: provider.slug });
    return { user, how: 'created', session: await insertLoginSession(tx, user.id, ttl) };
  }
}

/**
 * Opens the PKCE verifier of a sign-in.
 *
 * @param keys - The server's keys.
 * @param stateHash - SHA-256 of its state.
 * @param row - Its sealed verifier, key id and expiry.
 * @returns The verifier, registered with the redactor until the sign-in expires.
 * @throws SealedValueError when no key opens it.
 */
function openVerifier(
  keys: EnvironmentKeys,
  stateHash: Buffer,
  row: { verifier_sealed: Buffer; verifier_key_id: string; expires_at: Date },
): string {
  const verifier = openFor('sso', keys, verifierData(stateHash), {
    sealed: row.verifier_sealed,
    keyId: row.verifier_key_id,
  });
  secrets.addExpiring(verifier, row.expires_at);
  return verifier;
}
