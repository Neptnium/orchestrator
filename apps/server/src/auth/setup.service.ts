import { randomUUID, timingSafeEqual } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
} from '@nestjs/common';
import { sql } from 'kysely';
import { hashToken, randomToken } from '../common/crypto.js';
import { JsonLogger, LOGGER } from '../common/logger.js';
import { secrets } from '../common/secrets.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DATABASE, type Db, type DbOrTx } from '../db/database.js';
import { goneBefore, ServerInstances } from '../instances/server-instances.service.js';
import {
  AuthService,
  consumeAuthAttempt,
  LoginThrottledException,
  type LoginResult,
  MAX_ACTIVE_LOGIN_CHECKS,
} from './auth.service.js';
import { createFirstAccount, lockUsers } from '../organizations/organization-store.js';
import { hashPassword } from './password.js';
import { newPasswordProblem } from './password-reset.js';

/** How long a setup token stays valid after the server printed it. */
export const SETUP_TOKEN_TTL_MINUTES = 60;

/**
 * Quota key of setup attempts in `login_attempts`. One key for every caller:
 * the secret is the token, not the email, so the quota caps guesses globally.
 * Login keys are hex SHA-256 digests, so this one never collides with them.
 */
const SETUP_ATTEMPT_BUCKET = 'setup';

const THROTTLED_MESSAGE = 'Too many setup attempts. Wait a minute, then try again.';
const INVALID_TOKEN_MESSAGE =
  'Invalid setup token. Copy it from the latest FIRST-RUN SETUP line of the server logs.';
const EXPIRED_TOKEN_MESSAGE =
  'The setup token has expired. Restart the server to print a new one in its logs.';

/** First-run setup is over (or was never needed): an account already exists. */
export class SetupUnavailableException extends ConflictException {
  /** Builds the 409 answered once any account exists. */
  constructor() {
    super('Setup is not available: an account already exists. Log in instead.');
  }
}

/** Input of {@link SetupService.complete}. */
export interface SetupInput {
  /** The one-time token printed in the server logs. */
  token: string;
  /** Email of the first admin (lower-cased before storage). */
  email: string;
  /** Password of the first admin. */
  password: string;
}

/** The stored token as read by {@link SetupService}. */
interface StoredToken {
  token_hash: string;
  /** Whether it has not expired yet, by the database clock. */
  live: boolean;
}

/**
 * First-run setup: creates the first admin with a one-time token printed in
 * the server logs.
 *
 * @remarks
 * "Setup needed" means "no account exists", read from Postgres on every
 * request; nothing is kept in memory. When the admin is not seeded from the
 * environment and no account exists, {@link SetupService.prepare} issues a
 * random token (256 bits) at start, stores only its SHA-256 with an expiry
 * in `setup_tokens` (one row) and prints the token once in the logs. A
 * restart replaces it when its issuer has stopped. {@link SetupService.complete}
 * creates the admin, consumes the token and opens a login session in one
 * transaction that locks `users` against concurrent inserts, so two
 * concurrent requests create one admin, never two.
 */
@Injectable()
export class SetupService {
  private readonly logger: JsonLogger;
  /** Setup checks in flight on this server. */
  private activeChecks = 0;

  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(LOGGER) logger: JsonLogger,
    @Inject(AuthService) private readonly auth: AuthService,
    @Inject(ServerInstances) private readonly servers: ServerInstances,
  ) {
    this.logger = logger.child('setup');
  }

  /**
   * Tells whether the first-run setup is needed: no account exists.
   *
   * @param db - Connection or transaction to read with.
   * @returns True when no account exists.
   */
  async isNeeded(db: DbOrTx = this.db): Promise<boolean> {
    const any = await db.selectFrom('users').select('id').limit(1).executeTakeFirst();
    return any === undefined;
  }

  /**
   * Issues the setup token at start when setup is needed, and prints it.
   *
   * @remarks
   * With the admin seeded from the environment no token is ever created
   * (and a leftover one is deleted). Otherwise, when no account exists, a
   * new token replaces an expired token or one from a gone server, under the same
   * lock on `users` as {@link SetupService.complete}; it is printed only
   * after that commits. The printed line is the only place the token ever
   * appears: it is registered with the redactor, and that line alone skips
   * redaction ({@link JsonLogger.unredactedSetupNotice}).
   */
  async prepare(): Promise<void> {
    if (this.config.admin !== null) {
      await this.db.deleteFrom('setup_tokens').execute();
      return;
    }
    const token = randomToken();
    const issued = await this.db.transaction().execute(async (tx) => {
      await lockUsers(tx);
      if (!(await this.isNeeded(tx))) {
        await tx.deleteFrom('setup_tokens').execute();
        return null;
      }
      const current = await tx
        .selectFrom('setup_tokens')
        .innerJoin('server_instances', 'server_instances.id', 'setup_tokens.issued_by')
        .select('setup_tokens.id')
        .where('setup_tokens.expires_at', '>', sql<Date>`statement_timestamp()`)
        .where('server_instances.heartbeat_at', '>', goneBefore())
        .executeTakeFirst();
      if (current !== undefined) return null;
      const expiresAt = sql<Date>`statement_timestamp() + ${SETUP_TOKEN_TTL_MINUTES} * interval '1 minute'`;
      return tx
        .insertInto('setup_tokens')
        .values({
          id: 1,
          token_hash: hashToken(token),
          expires_at: expiresAt,
          issued_by: this.servers.id,
        })
        .onConflict((oc) =>
          oc.column('id').doUpdateSet({
            token_hash: (eb) => eb.ref('excluded.token_hash'),
            created_at: sql<Date>`statement_timestamp()`,
            expires_at: (eb) => eb.ref('excluded.expires_at'),
            issued_by: (eb) => eb.ref('excluded.issued_by'),
          }),
        )
        .returning('expires_at')
        .executeTakeFirstOrThrow();
    });
    if (issued === null) return;
    secrets.addExpiring(token, issued.expires_at);
    // The one log line that deliberately contains a secret; see the remarks.
    this.logger.unredactedSetupNotice(
      `*** FIRST-RUN SETUP: no account exists yet. Open the web app and create the admin ` +
        `with this one-time setup token: ${token} (valid ${String(SETUP_TOKEN_TTL_MINUTES)} ` +
        `minutes; a restart prints a new one) ***`,
      { expiresAt: issued.expires_at.toISOString() },
    );
  }

  /**
   * Creates the first admin, consumes the token and opens a login session.
   *
   * @remarks
   * Order: password rules (400), "an account exists" (409), the local slot
   * and the shared quota (429, as for login; every admitted attempt counts),
   * then the token (403), compared in constant time, before the password is
   * hashed. The transaction then locks `users` in `share row exclusive` mode
   * (no other insert can run until it commits), checks again that no account
   * exists and that the token row it locked still matches and is live, and
   * inserts the admin, deletes the token and inserts the login session.
   *
   * @param input - Token, email and password.
   * @returns The new admin and its login session.
   * @throws BadRequestException when the password breaks the rules.
   * @throws SetupUnavailableException (409) when an account already exists.
   * @throws LoginThrottledException (429) when the quota or local slots are exhausted.
   * @throws ForbiddenException (403) when the token is wrong, consumed or expired.
   */
  async complete(input: SetupInput): Promise<LoginResult> {
    const problem = newPasswordProblem(input.password);
    if (problem !== null) throw new BadRequestException(problem);
    if (!(await this.isNeeded())) throw new SetupUnavailableException();
    if (this.activeChecks >= MAX_ACTIVE_LOGIN_CHECKS) {
      throw new LoginThrottledException(1, THROTTLED_MESSAGE);
    }
    const presented = hashToken(input.token);
    let passwordHash: string;
    this.activeChecks++;
    try {
      await consumeAuthAttempt(this.db, SETUP_ATTEMPT_BUCKET, { message: THROTTLED_MESSAGE });
      const stored = await readToken(this.db);
      // Consumed by a setup that committed since the first check: same answer as then.
      if (stored === undefined && !(await this.isNeeded())) throw new SetupUnavailableException();
      checkToken(stored, presented);
      passwordHash = await hashPassword(input.password);
    } finally {
      this.activeChecks--;
    }

    const email = input.email.toLowerCase();
    const id = randomUUID();
    const result = await this.db.transaction().execute(async (tx) => {
      await lockUsers(tx);
      if (!(await this.isNeeded(tx))) throw new SetupUnavailableException();
      checkToken(await readToken(tx, true), presented);
      await createFirstAccount(tx, id, email, passwordHash);
      await tx.deleteFrom('setup_tokens').execute();
      return this.auth.openSession(tx, id);
    });
    this.logger.info('first admin created on the setup page', { email });
    return result;
  }
}

/**
 * Reads the stored setup token, if any.
 *
 * @param db - Connection or transaction.
 * @param lock - Lock the row until the transaction ends.
 * @returns The token hash and whether it is still live.
 */
async function readToken(db: DbOrTx, lock = false): Promise<StoredToken | undefined> {
  const query = db
    .selectFrom('setup_tokens')
    .select(['token_hash', sql<boolean>`expires_at > statement_timestamp()`.as('live')])
    .where('id', '=', 1);
  return (lock ? query.forUpdate() : query).executeTakeFirst();
}

/**
 * Checks a presented token against the stored one.
 *
 * @param stored - Stored token, or undefined when none is active.
 * @param presentedHash - SHA-256 (hex) of the presented token.
 * @throws ForbiddenException when there is no token, it differs, or it expired.
 */
function checkToken(stored: StoredToken | undefined, presentedHash: string): void {
  if (stored === undefined || !sameDigest(stored.token_hash, presentedHash)) {
    throw new ForbiddenException(INVALID_TOKEN_MESSAGE);
  }
  if (!stored.live) throw new ForbiddenException(EXPIRED_TOKEN_MESSAGE);
}

/**
 * Compares two hex digests in constant time.
 *
 * @param a - Hex digest.
 * @param b - Hex digest.
 * @returns True when equal.
 */
function sameDigest(a: string, b: string): boolean {
  const left = Buffer.from(a, 'hex');
  const right = Buffer.from(b, 'hex');
  return left.length === right.length && timingSafeEqual(left, right);
}
