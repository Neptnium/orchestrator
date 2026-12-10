import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type { Me } from '@app/protocol';
import { sql } from 'kysely';
import { hashToken, randomToken } from '../common/crypto.js';
import { JsonLogger, LOGGER } from '../common/logger.js';
import { APP_CONFIG, type AppConfig, PLACEHOLDER_ADMIN_PASSWORD } from '../config/config.js';
import { DATABASE, type Db } from '../db/database.js';
import { hashPassword, verifyPassword } from './password.js';

/** Name of the HTTP-only cookie that carries the login session token. */
export const SESSION_COOKIE = 'orch_sid';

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
   * Creates the admin account from the environment if it does not exist.
   *
   * @remarks
   * An existing account is left untouched: changing `ORCH_ADMIN_PASSWORD`
   * later does not reset the password.
   */
  async seedAdmin(): Promise<void> {
    const { email, password } = this.config.admin;
    if (password === PLACEHOLDER_ADMIN_PASSWORD) {
      this.logger.warn(
        '*** ORCH_ADMIN_PASSWORD is the placeholder from .env.example. Change it before exposing this server. ***',
      );
    }
    const existing = await this.db
      .selectFrom('users')
      .select('id')
      .where('email', '=', email)
      .executeTakeFirst();
    if (existing !== undefined) return;
    await this.db
      .insertInto('users')
      .values({ id: randomUUID(), email, password_hash: await hashPassword(password) })
      .onConflict((oc) => oc.column('email').doNothing())
      .execute();
    this.logger.info('admin account created', { email });
  }

  /**
   * Checks credentials and opens a login session.
   *
   * @param email - Email (case-insensitive).
   * @param password - Password.
   * @returns The session, or null when the credentials are wrong.
   */
  async login(email: string, password: string): Promise<LoginResult | null> {
    const user = await this.db
      .selectFrom('users')
      .select(['id', 'email', 'password_hash'])
      .where('email', '=', email.toLowerCase())
      .executeTakeFirst();
    if (user === undefined) {
      this.dummyHash ??= hashPassword(randomToken());
      await verifyPassword(password, await this.dummyHash);
      return null;
    }
    if (!(await verifyPassword(password, user.password_hash))) return null;
    const token = randomToken();
    const expiresAt = new Date(Date.now() + this.config.sessionTtlHours * 3600_000);
    await this.db
      .insertInto('auth_sessions')
      .values({ token_hash: hashToken(token), user_id: user.id, expires_at: expiresAt })
      .execute();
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
}
