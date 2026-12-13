import { randomUUID } from 'node:crypto';
import { type HttpException, Inject, Injectable } from '@nestjs/common';
import {
  type CreateSsoProviderRequestSchema,
  MAX_SSO_PROVIDERS,
  SSO_ERROR_HTTP_STATUS,
  ssoCallbackPath,
  type SsoErrorCode,
  type SsoLoginProvider,
  type SsoProvider,
  type UpdateSsoProviderRequestSchema,
} from '@app/protocol';
import { sql, type Selectable } from 'kysely';
import type { z } from 'zod';
import { apiError } from '../common/api-error.js';
import { JsonLogger, LOGGER } from '../common/logger.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DATABASE, type Db, type DbOrTx } from '../db/database.js';
import type { SsoProvidersTable } from '../db/schema.js';
import {
  type EnvironmentKey,
  openFor,
  type SealedValue,
  SealedValueError,
  sealFor,
} from '../environment/environment-cipher.js';
import { registerSecretForRedaction } from '../source-control/source-control-secrets.js';
import { emailAuthorityOf, OidcClient, OidcError } from './oidc-client.js';

/** A stored provider row. */
export type SsoProviderRow = Selectable<SsoProvidersTable>;

/** How long a used or expired sign-in is kept, so a replay reads `state_used`, in milliseconds. */
export const SSO_FLOW_RETENTION_MS = 24 * 60 * 60 * 1000;

/**
 * Builds the error answer of a provider settings route.
 *
 * @param code - The error code; its HTTP status comes from the protocol.
 * @param message - The message, free of secrets.
 * @returns The exception (`SsoApiError` body).
 */
export function ssoError(code: SsoErrorCode, message: string): HttpException {
  return apiError(SSO_ERROR_HTTP_STATUS[code], message, { code });
}

/**
 * Builds the additional authenticated data of a provider's client secret.
 *
 * @param providerId - Provider id.
 * @returns `<provider id>\0client_secret`.
 */
function clientSecretData(providerId: string): string {
  return `${providerId}\0client_secret`;
}

/**
 * Seals a provider's client secret.
 *
 * @param key - The current key.
 * @param providerId - Provider id.
 * @param secret - The secret.
 * @returns The envelope and the key's id.
 */
function sealClientSecret(key: EnvironmentKey, providerId: string, secret: string): SealedValue {
  return sealFor('sso', key, clientSecretData(providerId), secret);
}

/**
 * Tells whether a database error is a unique violation.
 *
 * @param error - Any thrown value.
 * @returns True for SQLSTATE 23505.
 */
function isUniqueViolation(error: unknown): boolean {
  return error !== null && typeof error === 'object' && 'code' in error && error.code === '23505';
}

/**
 * The identity providers of the instance: what the settings routes answer,
 * their sealed client secrets, and what the login page lists.
 *
 * @remarks
 * Every decision is read from Postgres; nothing is kept between calls but
 * the discovery cache of {@link OidcClient}. Client secrets are sealed with
 * the environment key (purpose `sso`), registered with the redactor when
 * stored and when opened, and never part of an answer.
 */
@Injectable()
export class SsoProvidersService {
  private readonly logger: JsonLogger;

  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(OidcClient) private readonly oidc: OidcClient,
    @Inject(LOGGER) logger: JsonLogger,
  ) {
    this.logger = logger.child('sso');
  }

  /** True when the server has a key to seal client secrets with. */
  get encryptionAvailable(): boolean {
    return this.config.environmentKeys.current !== null;
  }

  /**
   * Lists the providers for the login page.
   *
   * @returns Slug and display name of each provider, oldest first.
   */
  async loginProviders(): Promise<SsoLoginProvider[]> {
    const rows = await this.db
      .selectFrom('sso_providers')
      .select(['slug', 'display_name'])
      .orderBy('created_at')
      .orderBy('id')
      .execute();
    return rows.map((row) => ({ slug: row.slug, displayName: row.display_name }));
  }

  /**
   * Lists the providers for the settings page.
   *
   * @param origin - The server's browser-facing origin (callback URLs).
   * @returns The providers, oldest first.
   */
  async list(origin: string): Promise<SsoProvider[]> {
    const rows = await this.rows(this.db);
    return rows.map((row) => this.view(row, origin));
  }

  /**
   * Reads a provider by slug.
   *
   * @param slug - The slug.
   * @returns The row, or null.
   */
  async bySlug(slug: string): Promise<SsoProviderRow | null> {
    const row = await this.db
      .selectFrom('sso_providers')
      .selectAll()
      .where('slug', '=', slug)
      .executeTakeFirst();
    return row ?? null;
  }

  /**
   * Adds a provider after reading its discovery document.
   *
   * @param userId - The admin who adds it.
   * @param input - The provider (validated).
   * @param origin - The server's browser-facing origin.
   * @returns The provider.
   * @throws HttpException `encryption_key_missing`, `already_exists`,
   *   `limit_reached` or `discovery_failed`.
   */
  async create(
    userId: string,
    input: z.output<typeof CreateSsoProviderRequestSchema>,
    origin: string,
  ): Promise<SsoProvider> {
    const key = this.config.environmentKeys.current;
    if (key === null) {
      throw ssoError(
        'encryption_key_missing',
        'The server has no ORCH_ENVIRONMENT_KEY, so it cannot store a client secret',
      );
    }
    registerSecretForRedaction(input.clientSecret);
    await this.checkFree(this.db, input.slug, input.issuer, input.clientId);
    let issuer: string;
    try {
      issuer = (await this.oidc.discover(input.issuer, { fresh: true })).issuer;
    } catch (error) {
      if (!(error instanceof OidcError)) throw error;
      throw ssoError('discovery_failed', error.message);
    }
    const id = randomUUID();
    const sealed = sealClientSecret(key, id, input.clientSecret);
    try {
      const row = await this.db.transaction().execute(async (tx) => {
        await sql`select pg_advisory_xact_lock(hashtextextended('orch.sso.providers', 0))`.execute(
          tx,
        );
        const count = await tx
          .selectFrom('sso_providers')
          .select((eb) => eb.fn.countAll<string>().as('count'))
          .executeTakeFirstOrThrow();
        if (Number(count.count) >= MAX_SSO_PROVIDERS) {
          throw ssoError(
            'limit_reached',
            `At most ${String(MAX_SSO_PROVIDERS)} identity providers; remove one first`,
          );
        }
        await this.checkFree(tx, input.slug, issuer, input.clientId);
        return tx
          .insertInto('sso_providers')
          .values({
            id,
            slug: input.slug,
            display_name: input.displayName,
            issuer,
            client_id: input.clientId,
            client_secret_sealed: sealed.sealed,
            client_secret_key_id: sealed.keyId,
            allowed_domains: input.allowedDomains,
            password_login: input.passwordLogin,
            email_authority: emailAuthorityOf(issuer),
            created_by: userId,
          })
          .returningAll()
          .executeTakeFirstOrThrow();
      });
      this.logger.info('identity provider added', { provider: row.slug, issuer: row.issuer });
      return this.view({ ...row, linked_accounts: '0' }, origin);
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw ssoError(
          'already_exists',
          'A provider with this slug, or this issuer and client id, exists',
        );
      }
      throw error;
    }
  }

  /**
   * Changes what may change of a provider.
   *
   * @param providerId - Provider id.
   * @param input - The changes (validated).
   * @param origin - The server's browser-facing origin.
   * @returns The provider.
   * @throws HttpException `not_found`, or `encryption_key_missing` for a new
   *   secret without a key.
   */
  async update(
    providerId: string,
    input: z.output<typeof UpdateSsoProviderRequestSchema>,
    origin: string,
  ): Promise<SsoProvider> {
    let sealed: SealedValue | null = null;
    if (input.clientSecret !== undefined) {
      registerSecretForRedaction(input.clientSecret);
      const key = this.config.environmentKeys.current;
      if (key === null) {
        throw ssoError(
          'encryption_key_missing',
          'The server has no ORCH_ENVIRONMENT_KEY, so it cannot store a client secret',
        );
      }
      sealed = sealClientSecret(key, providerId, input.clientSecret);
    }
    const updated = await this.db
      .updateTable('sso_providers')
      .set({
        ...(input.displayName === undefined ? {} : { display_name: input.displayName }),
        ...(input.allowedDomains === undefined ? {} : { allowed_domains: input.allowedDomains }),
        ...(input.passwordLogin === undefined ? {} : { password_login: input.passwordLogin }),
        ...(sealed === null
          ? {}
          : { client_secret_sealed: sealed.sealed, client_secret_key_id: sealed.keyId }),
        updated_at: sql<Date>`now()`,
      })
      .where('id', '=', providerId)
      .returning('id')
      .executeTakeFirst();
    if (updated === undefined) throw ssoError('not_found', 'No such identity provider');
    const [row] = await this.rows(this.db, providerId);
    if (row === undefined) throw ssoError('not_found', 'No such identity provider');
    this.logger.info('identity provider changed', {
      provider: row.slug,
      fields: Object.keys(input).filter((field) => field !== 'clientSecret'),
      secretReplaced: sealed !== null,
    });
    return this.view(row, origin);
  }

  /**
   * Removes a provider, its account links and its sign-ins in progress. The
   * accounts stay; those without a password can no longer log in until a
   * provider links them again.
   *
   * @param providerId - Provider id.
   * @throws HttpException `not_found`.
   */
  async remove(providerId: string): Promise<void> {
    const removed = await this.db
      .deleteFrom('sso_providers')
      .where('id', '=', providerId)
      .returning(['slug'])
      .executeTakeFirst();
    if (removed === undefined) throw ssoError('not_found', 'No such identity provider');
    this.logger.info('identity provider removed', { provider: removed.slug });
  }

  /**
   * Opens a provider's client secret.
   *
   * @param row - The provider.
   * @returns The secret, registered with the redactor.
   * @throws SealedValueError when no key of the server opens it.
   */
  clientSecret(row: SsoProviderRow): string {
    const secret = openFor('sso', this.config.environmentKeys, clientSecretData(row.id), {
      sealed: row.client_secret_sealed,
      keyId: row.client_secret_key_id,
    });
    registerSecretForRedaction(secret);
    return secret;
  }

  /**
   * Prepares the stored secrets at server start: seals again with the
   * current key what a former key sealed, registers every secret that opens
   * with the redactor, and deletes the sign-ins that ended more than a day
   * ago. A secret no key opens is reported by count; its provider's
   * sign-ins fail (`internal`) until the admin enters the secret again.
   */
  async start(): Promise<void> {
    const rows = await this.db
      .selectFrom('sso_providers')
      .select(['id', 'client_secret_sealed', 'client_secret_key_id'])
      .execute();
    const current = this.config.environmentKeys.current;
    let resealed = 0;
    let unreadable = 0;
    for (const row of rows) {
      let secret: string;
      try {
        secret = openFor('sso', this.config.environmentKeys, clientSecretData(row.id), {
          sealed: row.client_secret_sealed,
          keyId: row.client_secret_key_id,
        });
      } catch (error) {
        if (!(error instanceof SealedValueError)) throw error;
        unreadable++;
        continue;
      }
      registerSecretForRedaction(secret);
      if (current === null || row.client_secret_key_id === current.id) continue;
      const sealed = sealClientSecret(current, row.id, secret);
      // Only if nobody replaced the secret meanwhile.
      await this.db
        .updateTable('sso_providers')
        .set({ client_secret_sealed: sealed.sealed, client_secret_key_id: sealed.keyId })
        .where('id', '=', row.id)
        .where('client_secret_key_id', '=', row.client_secret_key_id)
        .where('client_secret_sealed', '=', row.client_secret_sealed)
        .execute();
      resealed++;
    }
    if (resealed > 0) {
      this.logger.info('identity provider secrets sealed again with the current key', {
        count: resealed,
      });
    }
    if (unreadable > 0) {
      this.logger.warn(
        'identity provider secrets were sealed with a key this server does not have; enter them again',
        { count: unreadable },
      );
    }
    await pruneSsoFlows(this.db);
  }

  /**
   * Refuses a slug, or an issuer and client id, already in use.
   *
   * @param db - Connection or transaction.
   * @param slug - The slug.
   * @param issuer - The issuer.
   * @param clientId - The client id.
   * @throws HttpException `already_exists`.
   */
  private async checkFree(db: DbOrTx, slug: string, issuer: string, clientId: string) {
    const taken = await db
      .selectFrom('sso_providers')
      .select(['slug'])
      .where((eb) =>
        eb.or([
          eb('slug', '=', slug),
          eb.and([eb('issuer', '=', issuer), eb('client_id', '=', clientId)]),
        ]),
      )
      .executeTakeFirst();
    if (taken === undefined) return;
    throw ssoError(
      'already_exists',
      taken.slug === slug
        ? `The slug ${slug} is taken`
        : `The provider ${taken.slug} already uses this issuer and client id`,
    );
  }

  /**
   * Reads providers with their number of linked accounts.
   *
   * @param db - Connection or transaction.
   * @param providerId - Only this provider.
   * @returns The rows, oldest first.
   */
  private async rows(db: DbOrTx, providerId?: string) {
    let query = db
      .selectFrom('sso_providers as p')
      .selectAll('p')
      .select((eb) =>
        eb
          .selectFrom('sso_identities as i')
          .select(eb.fn.countAll<string>().as('count'))
          .whereRef('i.provider_id', '=', 'p.id')
          .as('linked_accounts'),
      )
      .orderBy('p.created_at')
      .orderBy('p.id');
    if (providerId !== undefined) query = query.where('p.id', '=', providerId);
    return query.execute();
  }

  /**
   * Builds the settings view of a provider (never its secret).
   *
   * @param row - The row and its linked accounts.
   * @param origin - The server's browser-facing origin.
   * @returns The provider.
   */
  private view(
    row: SsoProviderRow & { linked_accounts: string | number | bigint | null },
    origin: string,
  ): SsoProvider {
    return {
      id: row.id,
      slug: row.slug,
      displayName: row.display_name,
      issuer: row.issuer,
      clientId: row.client_id,
      allowedDomains: row.allowed_domains,
      passwordLogin: row.password_login,
      callbackUrl: `${origin}${ssoCallbackPath(row.slug)}`,
      linkedAccounts: Number(row.linked_accounts ?? 0),
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString(),
    };
  }
}

/**
 * Deletes the sign-ins that expired more than {@link SSO_FLOW_RETENTION_MS} ago.
 *
 * @param db - Connection or transaction.
 * @returns How many were deleted.
 */
export async function pruneSsoFlows(db: DbOrTx): Promise<number> {
  const result = await db
    .deleteFrom('sso_flows')
    .where(
      'expires_at',
      '<',
      sql<Date>`now() - make_interval(secs => ${SSO_FLOW_RETENTION_MS / 1000})`,
    )
    .executeTakeFirst();
  return Number(result.numDeletedRows);
}
