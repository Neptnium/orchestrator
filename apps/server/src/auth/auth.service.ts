import { randomUUID } from 'node:crypto';
import { HttpException, HttpStatus, Inject, Injectable } from '@nestjs/common';
import type { Me } from '@app/protocol';
import { sql } from 'kysely';
import { hashToken, randomToken } from '../common/crypto.js';
import { JsonLogger, LOGGER } from '../common/logger.js';
import { APP_CONFIG, type AppConfig, PLACEHOLDER_ADMIN_PASSWORD } from '../config/config.js';
import { DATABASE, type Db, type Tx } from '../db/database.js';
import { hashPassword, verifyPassword } from './password.js';
import { type PasswordResetResult, resetUserPassword } from './password-reset.js';

/** Name of the HTTP-only cookie that carries the login session token. */
export const SESSION_COOKIE = 'orch_sid';

/** Window for both login quotas and upper bound for the Retry-After header. */
export const LOGIN_WINDOW_SECONDS = 60;

const EMAIL_ATTEMPT_LIMIT = 5;
const GLOBAL_ATTEMPT_LIMIT = 30;

/** A login request exceeded a shared quota. */
export class LoginThrottledException extends HttpException {
  constructor() {
    super('Too many login attempts', HttpStatus.TOO_MANY_REQUESTS);
  }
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
 * Tonight: one admin seeded from the environment, scrypt password hashes,
 * opaque random session tokens stored as SHA-256 hashes. OIDC can be added
 * here later without touching controllers (they only see {@link Me}).
 */
@Injectable()
export class AuthService {
  private readonly logger: JsonLogger;
  /** Hash used to keep the timing of unknown-email logins close to real ones. */
  private dummyHash: Promise<string> | null = null;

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
   */
  async seedAdmin(): Promise<void> {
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
      user !== undefined && (await verifyPassword(PLACEHOLDER_ADMIN_PASSWORD, user.password_hash))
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
    return result;
  }

  /**
   * Checks credentials and opens a login session.
   *
   * @remarks
   * Reserves both Postgres-backed quotas before password verification, even
   * for an unknown email. Each bucket resets at the end of its fixed window.
   *
   * The session is inserted in a transaction that holds a share lock on the
   * user row and checks that the stored hash is still the one verified. A
   * password reset (which updates that row, then revokes sessions, in one
   * transaction) therefore either commits first, and this login is refused,
   * or waits for this insert, and then revokes the new session too.
   *
   * @param email - Email (case-insensitive).
   * @param password - Password.
   * @returns The session, or null when the credentials are wrong.
   * @throws LoginThrottledException when a login quota is exhausted.
   */
  async login(email: string, password: string): Promise<LoginResult | null> {
    const normalizedEmail = email.toLowerCase();
    await this.db.transaction().execute(async (tx) => {
      // Take the global row first on every server. A rejected email reservation
      // rolls back the global increment, and no transaction waits on scrypt.
      await consumeAttempt(tx, 'global', GLOBAL_ATTEMPT_LIMIT);
      await consumeAttempt(tx, hashToken(normalizedEmail), EMAIL_ATTEMPT_LIMIT);
      await tx
        .deleteFrom('login_attempts')
        .where('expires_at', '<=', sql<Date>`statement_timestamp()`)
        .execute();
    });

    const user = await this.db
      .selectFrom('users')
      .select(['id', 'email', 'password_hash'])
      .where('email', '=', normalizedEmail)
      .executeTakeFirst();
    if (user === undefined) {
      this.dummyHash ??= hashPassword(randomToken());
      await verifyPassword(password, await this.dummyHash);
      return null;
    }
    if (!(await verifyPassword(password, user.password_hash))) return null;
    if (password === PLACEHOLDER_ADMIN_PASSWORD) this.warnPlaceholder(user.email);
    const token = randomToken();
    const expiresAt = new Date(Date.now() + this.config.sessionTtlHours * 3600_000);
    const opened = await this.db.transaction().execute(async (tx) => {
      const current = await tx
        .selectFrom('users')
        .select('password_hash')
        .where('id', '=', user.id)
        .forShare()
        .executeTakeFirst();
      // Reset (or deleted) since it was verified: the password checked is no longer valid.
      if (current?.password_hash !== user.password_hash) return false;
      await tx
        .insertInto('auth_sessions')
        .values({ token_hash: hashToken(token), user_id: user.id, expires_at: expiresAt })
        .execute();
      return true;
    });
    if (!opened) return null;
    await this.db
      .deleteFrom('auth_sessions')
      .where('expires_at', '<', sql<Date>`now()`)
      .execute();
    return { user: { id: user.id, email: user.email }, token, expiresAt };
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
      .where('auth_sessions.token_hash', '=', hashToken(token))
      .where('auth_sessions.expires_at', '>', sql<Date>`now()`)
      .executeTakeFirst();
    return row ?? null;
  }

  /**
   * Ends a login session. Unknown tokens are ignored.
   *
   * @param token - Cookie value.
   */
  async logout(token: string): Promise<void> {
    await this.db.deleteFrom('auth_sessions').where('token_hash', '=', hashToken(token)).execute();
  }

  private warnPlaceholder(email: string): void {
    this.logger.warn(
      `*** The password of ${email} is still the placeholder from .env.example. ` +
        'Reset it: docker compose -f deploy/compose/docker-compose.yml exec -T server ' +
        `node dist/cli/reset-admin-password.js ${email} (new password on stdin). ***`,
    );
  }
}

async function consumeAttempt(tx: Tx, bucket: string, limit: number): Promise<void> {
  const expired = sql<boolean>`login_attempts.expires_at <= statement_timestamp()`;
  const result = await sql<{ bucket: string }>`
    insert into login_attempts (bucket, attempts, expires_at)
    values (${bucket}, 1, statement_timestamp() + ${LOGIN_WINDOW_SECONDS} * interval '1 second')
    on conflict (bucket) do update set
      attempts = case when ${expired} then 1 else login_attempts.attempts + 1 end,
      expires_at = case when ${expired} then excluded.expires_at else login_attempts.expires_at end
    where ${expired} or login_attempts.attempts < ${limit}
    returning bucket
  `.execute(tx);
  if (result.rows.length === 0) throw new LoginThrottledException();
}
