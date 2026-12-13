import { Inject, Injectable } from '@nestjs/common';
import type { SourceControlStatusReason } from '@app/protocol';
import { sql } from 'kysely';
import { JsonLogger, LOGGER } from '../common/logger.js';
import { secrets } from '../common/secrets.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DATABASE, type Db, type DbOrTx } from '../db/database.js';
import {
  type EnvironmentKey,
  type EnvironmentKeys,
  openFor,
  type SealedValue,
  SealedValueError,
  sealFor,
} from '../environment/environment-cipher.js';

/*
 * The secrets of source control connections, sealed at rest
 * (docs/protocol.md, "Secrets at rest"): AES-256-GCM under a key derived
 * from `ORCH_ENVIRONMENT_KEY` with its own HKDF info
 * (`source-control-secrets-v1`), with the connection id and the secret's
 * name as additional authenticated data, so a value moved to another row or
 * name does not open. One row of `source_control_secrets` per connection and
 * name: each provider names its own (`private_key`, `application_secret`…).
 */

/**
 * Builds the additional authenticated data of a connection's secret.
 *
 * @param connectionId - Connection id.
 * @param name - Name of the secret.
 * @returns `<connection id>\0<name>`.
 */
function secretData(connectionId: string, name: string): string {
  return `${connectionId}\0${name}`;
}

/**
 * Seals a secret of a connection.
 *
 * @param key - The current key.
 * @param connectionId - Connection id.
 * @param name - Name of the secret.
 * @param value - The secret, not empty.
 * @returns The envelope and the key's id.
 */
export function sealConnectionSecret(
  key: EnvironmentKey,
  connectionId: string,
  name: string,
  value: string,
): SealedValue {
  return sealFor('source_control', key, secretData(connectionId, name), value);
}

/**
 * Opens a secret of a connection.
 *
 * @param keys - The server's keys.
 * @param connectionId - Connection id.
 * @param name - Name of the secret.
 * @param stored - The envelope and the id of the key that sealed it.
 * @returns The secret.
 * @throws SealedValueError when no key has that id, or the envelope does not
 *   authenticate (damaged, or moved from another connection or name).
 */
export function openConnectionSecret(
  keys: EnvironmentKeys,
  connectionId: string,
  name: string,
  stored: SealedValue,
): string {
  return openFor('source_control', keys, secretData(connectionId, name), stored);
}

/**
 * The status of a connection whose stored secrets do not open.
 *
 * @remarks
 * Another key (or none) is `key_unavailable`: putting that key back, or
 * giving it in `ORCH_ENVIRONMENT_PREVIOUS_KEYS`, opens the secrets again. A
 * secret the right key does not authenticate is `secret_damaged`: no key
 * helps, the connection must be made again.
 *
 * @param error - Why the secret does not open.
 * @returns The status reason and its message, which names no secret.
 */
export function unreadableSecretStatus(error: SealedValueError): {
  reason: Extract<SourceControlStatusReason, 'key_unavailable' | 'secret_damaged'>;
  message: string;
} {
  return error.reason === 'damaged'
    ? {
        reason: 'secret_damaged',
        message: 'A stored secret is damaged or does not belong to this connection',
      }
    : {
        reason: 'key_unavailable',
        message:
          'The stored secrets were sealed with a key this server does not have (ORCH_ENVIRONMENT_KEY)',
      };
}

/**
 * Thrown when a secret must be stored and the server has no encryption key
 * (`ORCH_ENVIRONMENT_KEY`): the routes answer `encryption_key_missing`.
 */
export class EncryptionKeyMissingError extends Error {
  /** Builds the error. */
  constructor() {
    super('No ORCH_ENVIRONMENT_KEY: source control secrets cannot be stored');
    this.name = 'EncryptionKeyMissingError';
  }
}

/**
 * Returns the parts of a secret to register for redaction: the value, the
 * value trimmed and, for a value of several lines (a PEM private key), each
 * line of its body, so a log line that quotes one line still hides it.
 *
 * @param value - The secret.
 * @returns The texts to register.
 */
export function secretRedactionParts(value: string): string[] {
  const parts = [value, value.trim()];
  if (value.includes('\n')) {
    for (const line of value.split('\n')) {
      const trimmed = line.trim();
      if (trimmed !== '' && !trimmed.startsWith('-----')) parts.push(trimmed);
    }
  }
  return parts;
}

/**
 * Registers a secret with the server's redactor (see {@link secretRedactionParts}).
 *
 * @param value - The secret.
 */
export function registerSecretForRedaction(value: string): void {
  for (const part of secretRedactionParts(value)) secrets.add(part);
}

/**
 * Stores, opens and re-seals the secrets of source control connections.
 *
 * @remarks
 * Every secret is registered with the redactor when it is stored (callers
 * register a provider's answer even earlier, the moment it arrives) and
 * each time it is opened. At start, {@link SourceControlSecrets.start} seals
 * again with the current key what a former key sealed
 * (`ORCH_ENVIRONMENT_PREVIOUS_KEYS`) and registers every secret it can open.
 */
@Injectable()
export class SourceControlSecrets {
  private readonly logger: JsonLogger;

  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(LOGGER) logger: JsonLogger,
  ) {
    this.logger = logger.child('source-control');
  }

  /** True when the server has a key to seal secrets with (`encryptionAvailable`). */
  get available(): boolean {
    return this.config.environmentKeys.current !== null;
  }

  /**
   * Stores (or replaces) a secret of a connection.
   *
   * @param db - Connection or transaction; the connection's row must exist.
   * @param connectionId - Connection id.
   * @param name - Name of the secret.
   * @param value - The secret, not empty.
   * @throws EncryptionKeyMissingError without `ORCH_ENVIRONMENT_KEY`.
   */
  async put(db: DbOrTx, connectionId: string, name: string, value: string): Promise<void> {
    registerSecretForRedaction(value);
    const key = this.config.environmentKeys.current;
    if (key === null) throw new EncryptionKeyMissingError();
    const sealed = sealConnectionSecret(key, connectionId, name, value);
    await db
      .insertInto('source_control_secrets')
      .values({ connection_id: connectionId, name, sealed: sealed.sealed, key_id: sealed.keyId })
      .onConflict((conflict) =>
        conflict.columns(['connection_id', 'name']).doUpdateSet({
          sealed: sealed.sealed,
          key_id: sealed.keyId,
          updated_at: sql<Date>`now()`,
        }),
      )
      .execute();
  }

  /**
   * Opens a secret of a connection.
   *
   * @param db - Connection or transaction.
   * @param connectionId - Connection id.
   * @param name - Name of the secret.
   * @returns The secret, or null when the connection has none of that name.
   * @throws SealedValueError when the server cannot open it (`key_unavailable`).
   */
  async get(db: DbOrTx, connectionId: string, name: string): Promise<string | null> {
    const row = await db
      .selectFrom('source_control_secrets')
      .select(['sealed', 'key_id'])
      .where('connection_id', '=', connectionId)
      .where('name', '=', name)
      .executeTakeFirst();
    if (row === undefined) return null;
    const value = openConnectionSecret(this.config.environmentKeys, connectionId, name, {
      sealed: row.sealed,
      keyId: row.key_id,
    });
    registerSecretForRedaction(value);
    return value;
  }

  /**
   * Deletes secrets of a connection.
   *
   * @param db - Connection or transaction.
   * @param connectionId - Connection id.
   * @param name - Only this secret; every secret of the connection when absent.
   */
  async remove(db: DbOrTx, connectionId: string, name?: string): Promise<void> {
    let query = db.deleteFrom('source_control_secrets').where('connection_id', '=', connectionId);
    if (name !== undefined) query = query.where('name', '=', name);
    await query.execute();
  }

  /**
   * Prepares the stored secrets at server start: seals again with the
   * current key what a former key sealed, then registers every secret that
   * opens with the redactor. A secret no key opens is reported by count and
   * left as it is: its connection reports `key_unavailable` (or `secret_damaged`).
   */
  async start(): Promise<void> {
    const rows = await this.db
      .selectFrom('source_control_secrets')
      .select(['connection_id', 'name', 'sealed', 'key_id'])
      .execute();
    const current = this.config.environmentKeys.current;
    let resealed = 0;
    let unreadable = 0;
    for (const row of rows) {
      let value: string;
      try {
        value = openConnectionSecret(this.config.environmentKeys, row.connection_id, row.name, {
          sealed: row.sealed,
          keyId: row.key_id,
        });
      } catch (error) {
        if (!(error instanceof SealedValueError)) throw error;
        unreadable++;
        continue;
      }
      registerSecretForRedaction(value);
      if (current === null || row.key_id === current.id) continue;
      const sealed = sealConnectionSecret(current, row.connection_id, row.name, value);
      // Only if nobody replaced the secret meanwhile.
      await this.db
        .updateTable('source_control_secrets')
        .set({ sealed: sealed.sealed, key_id: sealed.keyId })
        .where('connection_id', '=', row.connection_id)
        .where('name', '=', row.name)
        .where('key_id', '=', row.key_id)
        .where('sealed', '=', row.sealed)
        .execute();
      resealed++;
    }
    if (resealed > 0) {
      this.logger.info('source control secrets sealed again with the current key', {
        count: resealed,
      });
    }
    if (unreadable > 0) {
      this.logger.warn(
        'source control secrets were sealed with a key this server does not have; connect again',
        { count: unreadable },
      );
    }
  }
}
