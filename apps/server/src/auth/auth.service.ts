import { randomUUID } from 'node:crypto';
import { HttpException, HttpStatus, Inject, Injectable } from '@nestjs/common';
import { emailDomain, type Me } from '@app/protocol';
import { sql } from 'kysely';
import { clientAddressBucket } from '../common/client-address.js';
import { hashToken, randomToken } from '../common/crypto.js';
import { JsonLogger, LOGGER } from '../common/logger.js';
import { APP_CONFIG, type AppConfig, PLACEHOLDER_ADMIN_PASSWORD } from '../config/config.js';
import { apiError } from '../common/api-error.js';
import { DATABASE, type Db, type DbOrTx } from '../db/database.js';
import { hashPassword, verifyPassword } from './password.js';
import { type PasswordResetResult, resetUserPassword } from './password-reset.js';

/** Name of the HTTP-only cookie that carries the login session token. */
export const SESSION_COOKIE = 'orch_sid';

const LOGIN_WINDOW_SECONDS = 60;
const EMAIL_ATTEMPT_LIMIT = 5;
const ADDRESS_ATTEMPT_LIMIT = 10;
/** Password checks (login) or setup checks one server runs at once, each. */
export const MAX_ACTIVE_LOGIN_CHECKS = 4;
/** The admin: the first account, by creation time then id. */
const FIRST_ACCOUNT = sql`select id from users order by created_at, id limit 1`;

/** Accounts checked for the placeholder password at start when no admin is configured. */
const PLACEHOLDER_CHECK_LIMIT = 10;

/**
 * Returns the key a client address is throttled under: the IPv4 address, or
 * the IPv6 `/64` prefix (an IPv4-mapped IPv6 address counts as IPv4).
 *
 * @param address - Client address.
 * @returns The key.
 */
export function loginAddressKey(address: string): string {
  if (isIP(address) !== 6) return address;
  const canonical = new SocketAddress({ address, family: 'ipv6' }).address;
  const mappedPrefix = '::ffff:';
  const mapped = canonical.startsWith(mappedPrefix) ? canonical.slice(mappedPrefix.length) : '';
  if (isIP(mapped) === 4) return mapped;

  const [start = '', end = ''] = canonical.split('::');
  const leading = start.split(':').filter(Boolean);
  const trailing = end.split(':').filter(Boolean);
  // The final two groups can be rendered as a single dotted IPv4 address.
  const zeros = 8 - leading.length - trailing.length - Number(end.includes('.'));
  const groups = [...leading, ...Array<string>(zeros).fill('0'), ...trailing];
  return `${groups.slice(0, 4).join(':')}::/64`;
}

/**
 * A login (or first-run setup) request exceeded its quota or the server has
 * no verification slot.
 */
export class LoginThrottledException extends HttpException {
  /**
   * Builds a throttle error with a retry delay for the HTTP response.
   * @param retryAfterSeconds - Seconds to wait before retrying.
   * @param message - Response message.
   */
  constructor(
    readonly retryAfterSeconds: number,
    message = 'Too many login attempts',
  ) {
    super(message, HttpStatus.TOO_MANY_REQUESTS);
  }
}

/**
 * A password login refused because the account must sign in with an
 * identity provider (its `passwordLogin` is off). Only answered once the
 * password was verified, so it tells nothing to someone who does not know it.
 */
export class SsoRequiredException extends HttpException {
  /**
   * Builds the 403 that names the provider to use.
   *
   * @param providerName - Display name of the provider.
   */
  constructor(providerName: string) {
    const message = `Password login is off for this account: sign in with ${providerName}.`;
    super(apiError(HttpStatus.FORBIDDEN, message, { code: 'sso_required' }).getResponse(), 403);
  }
}

/** A login session just opened, before its cookie is set. */
export interface OpenedLoginSession {
  /** Opaque token to put in the session cookie. Never logged. */
  token: string;
  /** When the login session expires. */
  expiresAt: Date;
}

/**
 * Opens a login session for an account: stores the SHA-256 of a new random
 * token with its expiry. Password login, first-run setup and single sign-on
 * all open sessions this way, so they behave the same afterwards (cookie,
 * expiry, logout).
 *
 * @param db - Connection or transaction (the caller's checks and this insert
 *   then commit together).
 * @param userId - The account.
 * @param ttlHours - Lifetime (`ORCH_SESSION_TTL_HOURS`).
 * @returns The token and its expiry.
 */
export async function insertLoginSession(
  db: DbOrTx,
  userId: string,
  ttlHours: number,
): Promise<OpenedLoginSession> {
  const token = randomToken();
  const expiresAt = new Date(Date.now() + ttlHours * 3600_000);
  await db
    .insertInto('auth_sessions')
    .values({ token_hash: hashToken(token), user_id: userId, expires_at: expiresAt })
    .execute();
  return { token, expiresAt };
}

/**
 * Deletes expired login sessions.
 *
 * @param db - Connection or transaction.
 */
export async function pruneLoginSessions(db: DbOrTx): Promise<void> {
  await db
    .deleteFrom('auth_sessions')
    .where('expires_at', '<', sql<Date>`now()`)
    .execute();
}

/** Result of a successful login. */
export interface LoginResult {
  /** The user. */
  user: Me;
  /** Opaque token to put in the session cookie. Never logged. */
  token: string;
  /** When the login session expires. */
  expiresAt: Date;
}

/**
 * The only place that knows how users are authenticated.
 *
 * @remarks
 * Password login: scrypt password hashes, opaque random session tokens
 * stored as SHA-256 hashes ({@link insertLoginSession}). Single sign-on
 * (`sso/`) verifies the identity elsewhere and opens the same sessions;
 * controllers only see {@link Me}. An account without a password (created
 * by a sign-in) is treated as an unknown email here.
 */
@Injectable()
export class AuthService {
  private readonly logger: JsonLogger;
  /** Hash used to keep the timing of unknown-email logins close to real ones. */
  private dummyHash: Promise<string> | null = null;
  /** Addresses or IPv6 prefixes with a verification in flight, bounded by MAX_ACTIVE_LOGIN_CHECKS. */
  private readonly activeLoginAddresses = new Set<string>();

  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(LOGGER) logger: JsonLogger,
  ) {
    this.logger = logger.child('auth');
  }

  /**
   * Creates the admin account from the environment if it does not exist,
   * then warns when the stored password is still the placeholder.
   *
   * @remarks
   * An existing account is left untouched: changing `ORCH_ADMIN_PASSWORD`
   * later does not change the stored password (no silent overwrite on boot).
   * The warning therefore checks the stored hash, not the configuration, and
   * repeats on every boot and every placeholder login until the password is
   * changed with {@link AuthService.resetPassword} (the
   * `reset-admin-password` command).
   *
   * Without `ORCH_ADMIN_EMAIL` / `ORCH_ADMIN_PASSWORD` nothing is seeded (the
   * first admin comes from the setup page, `SetupService`), but existing
   * accounts are still checked: an installation that relied on the former
   * compose defaults (`admin@example.com` and the placeholder) keeps its
   * account and its warning after upgrading. Only the environment seed can
   * store the placeholder (reset and setup refuse it), so the oldest
   * accounts are the ones to check; the limit keeps the start fast.
   */
  async seedAdmin(): Promise<void> {
    if (this.config.admin === null) {
      const accounts = await this.db
        .selectFrom('users')
        .select(['email', 'password_hash'])
        .orderBy('created_at')
        .limit(PLACEHOLDER_CHECK_LIMIT)
        .execute();
      for (const account of accounts) {
        if (account.password_hash === null) continue;
        if (await verifyPassword(PLACEHOLDER_ADMIN_PASSWORD, account.password_hash)) {
          this.warnPlaceholder(account.email);
        }
      }
      return;
    }
    const { email, password } = this.config.admin;
    const existing = await this.db
      .selectFrom('users')
      .select('id')
      .where('email', '=', email)
      .executeTakeFirst();
    if (existing === undefined) {
      await this.db
        .insertInto('users')
        .values({ id: randomUUID(), email, password_hash: await hashPassword(password) })
        .onConflict((oc) => oc.column('email').doNothing())
        .execute();
      this.logger.info('admin account created', { email });
    }
    if (await this.storedPasswordIsPlaceholder(email)) this.warnPlaceholder(email);
  }

  /**
   * Tells whether an account's stored password is the `.env.example` placeholder.
   *
   * @param email - Account email.
   * @returns True when the placeholder logs in to that account.
   */
  async storedPasswordIsPlaceholder(email: string): Promise<boolean> {
    const user = await this.db
      .selectFrom('users')
      .select('password_hash')
      .where('email', '=', email.toLowerCase())
      .executeTakeFirst();
    return (
      user?.password_hash !== undefined &&
      user.password_hash !== null &&
      (await verifyPassword(PLACEHOLDER_ADMIN_PASSWORD, user.password_hash))
    );
  }

  /**
   * Replaces an account's password and revokes all its login sessions.
   *
   * @param email - Account email.
   * @param newPassword - New password.
   * @returns How many sessions were revoked.
   * @throws Error when the password is too short or the placeholder, or the account does not exist.
   */
  async resetPassword(email: string, newPassword: string): Promise<PasswordResetResult> {
    const result = await resetUserPassword(this.db, email, newPassword);
    this.logger.info('password reset', { email, revokedSessions: result.revokedSessions });
    if (!result.audited)
      this.logger.error('audit event not recorded', { action: 'auth.password_reset' });
    return result;
  }

  /**
   * Checks credentials and opens a login session.
   *
   * @remarks
   * Reserves at most one local verification slot per IPv4 address or IPv6
   * /64 and charges the same Postgres-backed quota followed by the quota for
   * that address or prefix and email. Both apply to unknown emails. The slot
   * is released after verification and each quota resets after its window.
   *
   * The session is inserted in a transaction that holds a share lock on the
   * user row and checks that the stored hash is still the one verified. A
   * password reset (which updates that row, then revokes sessions, in one
   * transaction) therefore either commits first, and this login is refused,
   * or waits for this insert, and then revokes the new session too.
   *
   * Once the password is verified, an identity provider whose
   * `passwordLogin` is off may still refuse the login: when the account is
   * linked to it or its email domain is one of the provider's allowed
   * domains, unless the account is the admin (the break-glass account, so a
   * broken provider never locks the instance out).
   *
   * @param email - Email (case-insensitive).
   * @param password - Password.
   * @param address - Client IP address from the socket or a trusted proxy.
   * @returns The session, or null when the credentials are wrong.
   * @throws LoginThrottledException when a quota or local slot is exhausted.
   * @throws SsoRequiredException (403) when the account must sign in with a provider.
   */
  async login(email: string, password: string, address: string): Promise<LoginResult | null> {
    const user = await this.verifyLogin(
      email.toLowerCase(),
      password,
      clientAddressBucket(address),
    );
    if (user === null) return null;
    if (password === PLACEHOLDER_ADMIN_PASSWORD) this.warnPlaceholder(user.email);
    const admin = await this.isAdmin(user.id);
    if (!admin) {
      const provider = await this.providerRequiredFor(user.id, user.email);
      if (provider !== null) throw new SsoRequiredException(provider);
    }
    const opened = await this.db.transaction().execute(async (tx) => {
      const current = await tx
        .selectFrom('users')
        .select('password_hash')
        .where('id', '=', user.id)
        .forShare()
        .executeTakeFirst();
      // Reset (or deleted) since it was verified: the password checked is no longer valid.
      if (current?.password_hash !== user.password_hash) return null;
      return insertLoginSession(tx, user.id, this.config.sessionTtlHours);
    });
    if (opened === null) return null;
    await pruneLoginSessions(this.db);
    return { user: { id: user.id, email: user.email, admin }, ...opened };
  }

  /**
   * Finds the identity provider that keeps an account from logging in with
   * a password: one whose `passwordLogin` is off and to which the account is
   * linked, or whose allowed domains include the account's email domain.
   *
   * @param userId - The account.
   * @param email - Its email.
   * @returns The display name of the oldest such provider, or null.
   */
  private async providerRequiredFor(userId: string, email: string): Promise<string | null> {
    const row = await this.db
      .selectFrom('sso_providers as p')
      .select('p.display_name')
      .where('p.password_login', '=', false)
      .where((eb) =>
        eb.or([
          eb.exists(
            eb
              .selectFrom('sso_identities as i')
              .select('i.subject')
              .whereRef('i.provider_id', '=', 'p.id')
              .where('i.user_id', '=', userId),
          ),
          sql<boolean>`${emailDomain(email)} = any(p.allowed_domains)`,
        ]),
      )
      .orderBy('p.created_at')
      .orderBy('p.id')
      .executeTakeFirst();
    return row?.display_name ?? null;
  }

  /**
   * Resolves a session cookie token to its user.
   *
   * @param token - Cookie value.
   * @returns The user, or null when the token is unknown or expired.
   */
  async userForToken(token: string): Promise<Me | null> {
    const row = await this.db
      .selectFrom('auth_sessions')
      .innerJoin('users', 'users.id', 'auth_sessions.user_id')
      .select(['users.id', 'users.email'])
      .select(sql<boolean>`users.id = (${FIRST_ACCOUNT})`.as('admin'))
      .where('auth_sessions.token_hash', '=', hashToken(token))
      .where('auth_sessions.expires_at', '>', sql<Date>`now()`)
      .executeTakeFirst();
    return row ?? null;
  }

  /**
   * Tells whether an account is an admin.
   *
   * @remarks
   * The first account is the admin (docs/protocol.md, "Who manages them"):
   * the one the first-run setup created or `ORCH_ADMIN_EMAIL` seeded. Until
   * invitations exist it is the only account.
   *
   * @param userId - Account id.
   * @returns True for the first account.
   */
  async isAdmin(userId: string): Promise<boolean> {
    const row = await this.db
      .selectNoFrom(sql<boolean>`${userId}::uuid = (${FIRST_ACCOUNT})`.as('admin'))
      .executeTakeFirstOrThrow();
    return row.admin;
  }

  /**
   * Ends a login session. Unknown tokens are ignored.
   *
   * @param token - Cookie value.
   */
  async logout(token: string): Promise<void> {
    await this.db.deleteFrom('auth_sessions').where('token_hash', '=', hashToken(token)).execute();
  }

  private async verifyLogin(email: string, password: string, addressKey: string) {
    if (
      this.activeLoginAddresses.has(addressKey) ||
      this.activeLoginAddresses.size >= MAX_ACTIVE_LOGIN_CHECKS
    ) {
      throw new LoginThrottledException(1);
    }
    this.activeLoginAddresses.add(addressKey);
    try {
      await consumeAuthAttempt(this.db, hashToken(`address:${addressKey}`), {
        limit: ADDRESS_ATTEMPT_LIMIT,
      });
      await consumeAuthAttempt(this.db, hashToken(JSON.stringify([addressKey, email])));
      const user = await this.db
        .selectFrom('users')
        .select(['id', 'email', 'password_hash'])
        .where('email', '=', email)
        .executeTakeFirst();
      // No account, or one without a password (single sign-on only): same work, same answer.
      if (user?.password_hash === undefined || user.password_hash === null) {
        this.dummyHash ??= hashPassword(randomToken());
        await verifyPassword(password, await this.dummyHash);
        return null;
      }
      return (await verifyPassword(password, user.password_hash))
        ? { ...user, password_hash: user.password_hash }
        : null;
    } finally {
      this.activeLoginAddresses.delete(addressKey);
    }
  }

  private warnPlaceholder(email: string): void {
    this.logger.warn(
      `*** The password of ${email} is still the placeholder from .env.example. ` +
        'Reset it: docker compose -f deploy/compose/docker-compose.yml exec -T server ' +
        `node dist/cli/reset-admin-password.js ${email} (new password on stdin). ***`,
    );
  }
}

/**
 * Charges one attempt to a shared 60-second fixed-window quota, kept in
 * Postgres so it holds across server instances and restarts.
 *
 * @remarks
 * Login hashes the address or IPv6 prefix, with the email for the narrower quota.
 * First-run setup uses one global key (`SetupService`).
 *
 * @param db - Database.
 * @param bucket - Quota key.
 * @param options - Override the default limit of five and the 429 message.
 * @throws LoginThrottledException (retry after 60 s) when the quota is exhausted.
 */
export async function consumeAuthAttempt(
  db: Db,
  bucket: string,
  { limit = EMAIL_ATTEMPT_LIMIT, message }: { limit?: number; message?: string } = {},
): Promise<void> {
  const expired = sql<boolean>`login_attempts.expires_at <= statement_timestamp()`;
  const result = await sql<{ bucket: string }>`
    insert into login_attempts (bucket, attempts, expires_at)
    values (${bucket}, 1, statement_timestamp() + ${LOGIN_WINDOW_SECONDS} * interval '1 second')
    on conflict (bucket) do update set
      attempts = case when ${expired} then 1 else login_attempts.attempts + 1 end,
      expires_at = case when ${expired} then excluded.expires_at else login_attempts.expires_at end
    where ${expired} or login_attempts.attempts < ${limit}
    returning bucket
  `.execute(db);
  if (result.rows.length === 0) throw new LoginThrottledException(LOGIN_WINDOW_SECONDS, message);
  await db
    .deleteFrom('login_attempts')
    .where('expires_at', '<=', sql<Date>`statement_timestamp()`)
    .execute();
}
