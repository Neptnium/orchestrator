import { randomUUID } from 'node:crypto';
import {
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  NotFoundException,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import { emailDomain, type Me } from '@app/protocol';
import { sql } from 'kysely';
import { BLOB_STORE, type BlobStore } from '../blob/blob-store.js';
import { clientAddressBucket } from '../common/client-address.js';
import { hashToken, randomToken } from '../common/crypto.js';
import { JsonLogger, LOGGER } from '../common/logger.js';
import { APP_CONFIG, type AppConfig, PLACEHOLDER_ADMIN_PASSWORD } from '../config/config.js';
import { apiError } from '../common/api-error.js';
import { DATABASE, type Db, type DbOrTx, type Tx } from '../db/database.js';
import { BlobCleanupService } from '../jobs/blob-cleanup.service.js';
import { readInstallationSettingFields } from './installation-setting-page.js';
import { createFirstAccount, lockUsers, readMe } from '../organizations/organization-store.js';
import { pruneExpiredAuthAttemptsWhenDue } from './login-attempts.js';
import { hashPassword, verifyPassword } from './password.js';
import { type PasswordResetResult, resetUserPassword } from './password-reset.js';
import { avatarMediaType, profileAvatarUrl } from './profile-avatar.js';

/** Name of the HTTP-only cookie that carries the login session token. */
export const SESSION_COOKIE = 'orch_sid';

const LOGIN_WINDOW_SECONDS = 60;
const EMAIL_ATTEMPT_LIMIT = 5;
const ADDRESS_ATTEMPT_LIMIT = 10;
/** Password checks (login) or setup checks one server runs at once, each. */
export const MAX_ACTIVE_LOGIN_CHECKS = 4;

/** Accounts checked for the placeholder password at start when no admin is configured. */
const PLACEHOLDER_CHECK_LIMIT = 10;

function avatarPrefix(userId: string, version: string): string {
  return `users/${userId}/avatars/${version}`;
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
 * @param ttlHours - Lifetime in hours. {@link openLoginSession} passes the
 *   one set in Settings, Sign-in.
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
 * Opens a login session that lasts as long as Settings, Sign-in, "Stay
 * signed in for" says (`signIn.sessionHours` in the installation settings).
 *
 * @remarks
 * The lifetime is read at each login, in the caller's transaction: a change
 * applies to the next login, and sessions already open keep their expiry.
 * Until the `signIn` area is imported, the environment's lifetime applies.
 * @param db - Connection or transaction (the caller's checks and this insert
 *   then commit together).
 * @param userId - The account.
 * @param environmentHours - The lifetime the environment gives
 *   (`ORCH_SESSION_TTL_HOURS`, `config.sessionTtlHours`).
 * @returns The token and its expiry.
 */
export async function openLoginSession(
  db: DbOrTx,
  userId: string,
  environmentHours: number,
): Promise<OpenedLoginSession> {
  const fields = await readInstallationSettingFields(db, {
    'signIn.sessionHours': environmentHours,
  });
  return insertLoginSession(db, userId, fields['signIn.sessionHours'].value);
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
    @Inject(BLOB_STORE) private readonly blobs: BlobStore,
    @Inject(BlobCleanupService) private readonly blobCleanup: BlobCleanupService,
  ) {
    this.logger = logger.child('auth');
  }

  /**
   * Creates the first account and organization on an empty instance,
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
    const existing = await this.db.selectFrom('users').select('id').limit(1).executeTakeFirst();
    if (existing === undefined) {
      const passwordHash = await hashPassword(password);
      const created = await this.db.transaction().execute(async (tx) => {
        await lockUsers(tx);
        const account = await tx.selectFrom('users').select('id').limit(1).executeTakeFirst();
        if (account !== undefined) return false;
        await createFirstAccount(tx, randomUUID(), email, passwordHash);
        return true;
      });
      if (created) this.logger.info('admin account created', { email });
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
        .where('disabled_at', 'is', null)
        .where('id', '=', user.id)
        .forShare()
        .executeTakeFirst();
      // Reset (or deleted) since it was verified: the password checked is no longer valid.
      if (current?.password_hash !== user.password_hash) return null;
      return this.openSession(tx, user.id);
    });
    if (opened === null) return null;
    await pruneLoginSessions(this.db);
    return opened;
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
   * Opens a session for an account already admitted by the caller's transaction.
   *
   * @param tx - Admission transaction.
   * @param userId - Admitted account.
   * @returns The account and newly opened login session.
   * @throws Error if the admitted account disappeared.
   */
  async openSession(tx: Tx, userId: string): Promise<LoginResult> {
    const session = await openLoginSession(tx, userId, this.config.sessionTtlHours);
    const user = await readMe(tx, { userId });
    if (user === null) throw new Error('Login account disappeared');
    return { user, ...session };
  }

  /**
   * Resolves a session cookie to its account, or null for an unknown or expired token.
   *
   * @param token - Opaque session cookie.
   * @returns The account and its current membership, or null.
   */
  async userForToken(token: string): Promise<Me | null> {
    return readMe(this.db, { tokenHash: hashToken(token) });
  }

  /**
   * Sets or clears the authenticated user's display name.
   * @param userId - Authenticated account id.
   * @param name - Validated display name, or null to clear it.
   * @returns The updated account.
   */
  async updateProfileName(userId: string, name: string | null): Promise<Me> {
    return this.updateProfile(this.db, userId, { display_name: name });
  }

  /**
   * Stores an image and publishes its new version atomically with the cleanup intent.
   * @param userId - Authenticated account id.
   * @param data - Size-limited upload bytes.
   * @returns The updated account.
   * @throws UnsupportedMediaTypeException for bytes outside the supported image formats.
   */
  async uploadAvatar(userId: string, data: Buffer): Promise<Me> {
    if (avatarMediaType(data) === null) {
      throw new UnsupportedMediaTypeException('Expected a PNG, JPEG, or WebP image');
    }
    const version = randomUUID();
    const prefix = avatarPrefix(userId, version);
    return this.blobCleanup.stagePrefix(prefix, () =>
      this.db.transaction().execute(async (tx) => {
        await this.blobCleanup.keepOnCommit(tx, prefix);
        await this.blobs.put(`${prefix}/image`, data);
        return this.updateProfile(tx, userId, { avatar_version: version });
      }),
    );
  }

  /**
   * Clears the account's avatar and queues its bytes for deletion.
   * @param userId - Authenticated account id.
   * @returns The updated account.
   */
  async removeAvatar(userId: string): Promise<Me> {
    return this.updateProfile(this.db, userId, { avatar_version: null });
  }

  /**
   * Loads the authenticated account's current avatar.
   * @param user - Authenticated account and current avatar URL.
   * @param version - Requested avatar version.
   * @returns Verified media type and image bytes.
   * @throws NotFoundException when the avatar is stale or missing.
   */
  async readAvatar(user: Me, version: unknown): Promise<{ data: Buffer; type: string }> {
    if (typeof version !== 'string' || user.avatarUrl !== profileAvatarUrl(version)) {
      throw new NotFoundException('Avatar not found');
    }
    const data = await this.blobs.get(`${avatarPrefix(user.id, version)}/image`);
    if (data === null) throw new NotFoundException('Avatar not found');
    const type = avatarMediaType(data);
    if (type === null) throw new NotFoundException('Avatar not found');
    return { data, type };
  }

  private async updateProfile(
    db: DbOrTx,
    userId: string,
    fields: { display_name?: string | null; avatar_version?: string | null },
  ): Promise<Me> {
    await db.updateTable('users').set(fields).where('id', '=', userId).execute();
    const user = await readMe(db, { userId });
    if (user === null) throw new NotFoundException('Account not found');
    return user;
  }

  /**
   * Reads the account's instance admin flag.
   *
   * @param userId - Account to look up.
   * @returns True when the account can administer the instance.
   */
  async isAdmin(userId: string): Promise<boolean> {
    const row = await this.db
      .selectFrom('users')
      .select('instance_admin')
      .where('id', '=', userId)
      .executeTakeFirst();
    return row?.instance_admin ?? false;
  }

  /**
   * Charges the shared login address quota, also used by public invitation requests.
   *
   * @param address - Direct or trusted client IP address.
   * @throws LoginThrottledException when the address exceeded its quota.
   */
  async consumeAddressAttempt(address: string): Promise<void> {
    await consumeAuthAttempt(this.db, hashToken(`address:${clientAddressBucket(address)}`), {
      limit: ADDRESS_ATTEMPT_LIMIT,
    });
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
 * Expired rows are pruned at most once per
 * `AUTH_ATTEMPT_PRUNE_INTERVAL_MS`, not on every call (public artifact
 * publication reads charge this quota too).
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
  // The upsert above restarts an expired window by itself; deleting stale
  // rows is housekeeping, so it runs at most once per interval per server.
  await pruneExpiredAuthAttemptsWhenDue(db);
}
