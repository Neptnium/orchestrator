import { Inject, Injectable } from '@nestjs/common';
import type { ModelApiKey, ModelGatewayApi } from '@app/protocol';
import { JsonLogger, LOGGER } from '../common/logger.js';
import { secrets } from '../common/secrets.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DATABASE, type Db } from '../db/database.js';
import {
  type EnvironmentKey,
  type EnvironmentKeys,
  openFor,
  type SealedValue,
  SealedValueError,
  sealFor,
} from '../environment/environment-cipher.js';

/*
 * The users' API keys of the model gateway, sealed at rest
 * (docs/protocol.md, "Model gateway"): AES-256-GCM under a key derived from
 * `ORCH_ENVIRONMENT_KEY` with its own HKDF info (`model-api-keys-v1`), with
 * the user id and the API as additional authenticated data, so a value moved
 * to another row does not open.
 */

/**
 * Builds the additional authenticated data of a user's API key.
 *
 * @param userId - The key's owner.
 * @param api - The vendor API.
 * @returns `<user id>\0<api>`.
 */
function keyData(userId: string, api: ModelGatewayApi): string {
  return `${userId}\0${api}`;
}

/**
 * Seals a user's API key.
 *
 * @param key - The server's current key.
 * @param userId - The key's owner.
 * @param api - The vendor API.
 * @param apiKey - The API key.
 * @returns The envelope and the server key's id.
 */
export function sealModelApiKey(
  key: EnvironmentKey,
  userId: string,
  api: ModelGatewayApi,
  apiKey: string,
): SealedValue {
  return sealFor('model_api_keys', key, keyData(userId, api), apiKey);
}

/**
 * Opens a user's API key.
 *
 * @param keys - The server's keys.
 * @param userId - The key's owner.
 * @param api - The vendor API.
 * @param stored - The envelope and the id of the server key that sealed it.
 * @returns The API key.
 * @throws SealedValueError when no server key has that id, or the envelope
 *   does not authenticate (damaged, or moved from another row).
 */
export function openModelApiKey(
  keys: EnvironmentKeys,
  userId: string,
  api: ModelGatewayApi,
  stored: SealedValue,
): string {
  return openFor('model_api_keys', keys, keyData(userId, api), stored);
}

/**
 * Thrown when a key must be stored and the server has no encryption key
 * (`ORCH_ENVIRONMENT_KEY`): the route answers `encryption_key_missing`.
 */
export class ModelApiKeyEncryptionMissingError extends Error {
  /** Builds the error. */
  constructor() {
    super('No ORCH_ENVIRONMENT_KEY: API keys cannot be stored');
    this.name = 'ModelApiKeyEncryptionMissingError';
  }
}

/**
 * Stores, lists and opens the users' API keys of the model gateway.
 *
 * @remarks
 * Every value is registered with the redactor before it is stored and when
 * it is opened. Nothing here logs a value, nor keeps one between calls: the
 * gateway opens the key at each request it relays.
 */
@Injectable()
export class ModelApiKeysService {
  private readonly logger: JsonLogger;

  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(LOGGER) logger: JsonLogger,
  ) {
    this.logger = logger.child('model-api-keys');
  }

  /**
   * Registers every stored key for redaction, and seals again with the
   * current server key those a former one sealed (key rotation).
   *
   * @throws Error when the database fails.
   */
  async start(): Promise<void> {
    const rows = await this.db
      .selectFrom('model_api_keys')
      .select(['user_id', 'api', 'sealed', 'key_id'])
      .execute();
    const current = this.config.environmentKeys.current;
    let resealed = 0;
    let unreadable = 0;
    for (const row of rows) {
      let value: string;
      try {
        value = openModelApiKey(this.config.environmentKeys, row.user_id, row.api, {
          sealed: row.sealed,
          keyId: row.key_id,
        });
      } catch (error) {
        if (!(error instanceof SealedValueError)) throw error;
        unreadable++;
        continue;
      }
      secrets.add(value);
      if (current === null || row.key_id === current.id) continue;
      const sealed = sealModelApiKey(current, row.user_id, row.api, value);
      // Only if nobody replaced the key meanwhile.
      await this.db
        .updateTable('model_api_keys')
        .set({ sealed: sealed.sealed, key_id: sealed.keyId })
        .where('user_id', '=', row.user_id)
        .where('api', '=', row.api)
        .where('key_id', '=', row.key_id)
        .execute();
      resealed++;
    }
    if (resealed > 0) {
      this.logger.info('API keys sealed again with the current key', { count: resealed });
    }
    if (unreadable > 0) {
      this.logger.warn(
        'API keys were sealed with a key this server does not have; store them again',
        {
          count: unreadable,
        },
      );
    }
  }

  /**
   * Tells whether a user exists.
   *
   * @param userId - The user.
   * @returns True when the account exists.
   */
  async userExists(userId: string): Promise<boolean> {
    const row = await this.db
      .selectFrom('users')
      .select('id')
      .where('id', '=', userId)
      .executeTakeFirst();
    return row !== undefined;
  }

  /**
   * Lists a user's stored keys, without their values.
   *
   * @param userId - The user.
   * @returns One entry per API with a key, in API order.
   */
  async list(userId: string): Promise<ModelApiKey[]> {
    const rows = await this.db
      .selectFrom('model_api_keys')
      .select(['api', 'updated_at'])
      .where('user_id', '=', userId)
      .orderBy('api')
      .execute();
    return rows.map((row) => ({ api: row.api, updatedAt: row.updated_at.toISOString() }));
  }

  /**
   * Stores (or replaces) a user's key for one API.
   *
   * @param userId - The user, who must exist.
   * @param api - The vendor API.
   * @param apiKey - The API key.
   * @returns The stored key, without its value.
   * @throws ModelApiKeyEncryptionMissingError without `ORCH_ENVIRONMENT_KEY`.
   */
  async put(userId: string, api: ModelGatewayApi, apiKey: string): Promise<ModelApiKey> {
    const current = this.config.environmentKeys.current;
    if (current === null) throw new ModelApiKeyEncryptionMissingError();
    secrets.add(apiKey);
    const sealed = sealModelApiKey(current, userId, api, apiKey);
    const row = await this.db
      .insertInto('model_api_keys')
      .values({ user_id: userId, api, sealed: sealed.sealed, key_id: sealed.keyId })
      .onConflict((conflict) =>
        conflict.columns(['user_id', 'api']).doUpdateSet({
          sealed: sealed.sealed,
          key_id: sealed.keyId,
          updated_at: new Date(),
        }),
      )
      .returning(['api', 'updated_at'])
      .executeTakeFirstOrThrow();
    this.logger.info('API key stored', { userId, api });
    return { api: row.api, updatedAt: row.updated_at.toISOString() };
  }

  /**
   * Removes a user's key for one API. Sessions already given a gateway token
   * keep it, but the gateway refuses their next request (`key_not_configured`).
   *
   * @param userId - The user.
   * @param api - The vendor API.
   * @returns Whether there was a key.
   */
  async remove(userId: string, api: ModelGatewayApi): Promise<boolean> {
    const result = await this.db
      .deleteFrom('model_api_keys')
      .where('user_id', '=', userId)
      .where('api', '=', api)
      .executeTakeFirst();
    const removed = result.numDeletedRows > 0n;
    if (removed) this.logger.info('API key removed', { userId, api });
    return removed;
  }

  /**
   * Tells whether a user has a key for one API, without opening it.
   *
   * @param userId - The user.
   * @param api - The vendor API.
   * @returns True when a key is stored.
   */
  async has(userId: string, api: ModelGatewayApi): Promise<boolean> {
    const row = await this.db
      .selectFrom('model_api_keys')
      .select('api')
      .where('user_id', '=', userId)
      .where('api', '=', api)
      .executeTakeFirst();
    return row !== undefined;
  }

  /**
   * Opens a user's key for one API, registering it for redaction first.
   *
   * @param userId - The user.
   * @param api - The vendor API.
   * @returns The API key; null when none is stored, or when it was sealed
   *   with a server key this server does not have (logged, never the value).
   */
  async open(userId: string, api: ModelGatewayApi): Promise<string | null> {
    const row = await this.db
      .selectFrom('model_api_keys')
      .select(['sealed', 'key_id'])
      .where('user_id', '=', userId)
      .where('api', '=', api)
      .executeTakeFirst();
    if (row === undefined) return null;
    try {
      const value = openModelApiKey(this.config.environmentKeys, userId, api, {
        sealed: row.sealed,
        keyId: row.key_id,
      });
      secrets.add(value);
      return value;
    } catch (error) {
      if (!(error instanceof SealedValueError)) throw error;
      this.logger.warn('API key cannot be opened', { userId, api, reason: error.message });
      return null;
    }
  }
}
