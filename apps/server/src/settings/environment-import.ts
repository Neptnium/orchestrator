import {
  type InstallationSettingArea,
  type InstallationSettingKey,
  type InstallationSettingSource,
  type InstallationSettings,
  INSTALLATION_SETTING_KEYS,
  installationSettingDefinition,
} from '@app/protocol';
import { insertAuditEvent, SYSTEM_ACTOR } from '../audit/audit-record.js';
import type { JsonLogger } from '../common/logger.js';
import type { AppConfig } from '../config/config.js';
import { sql } from 'kysely';
import type { Db } from '../db/database.js';
import { areasServedFromStore, environmentSettings } from './areas/index.js';
import {
  type StoredInstallationSetting,
  lockInstallationSettings,
  markAreaImported,
  readImportedAreas,
  readStoredInstallationSettings,
  removeInstallationSettingRow,
  sameSettingValue,
  storeInstallationSettingRow,
} from './installation-settings-store.js';

/** What one run of the import does, as lists of setting keys. */
export interface EnvironmentImportPlan {
  /** Rows to write: a copy of the environment (`environment`) or a final import (`imported`). */
  writes: { key: InstallationSettingKey; value: unknown; source: InstallationSettingSource }[];
  /** Rows to remove: copies of a variable that is back to its default. */
  deletes: InstallationSettingKey[];
  /**
   * Settings read from the store whose variable is still set to another
   * value: the variable is ignored.
   */
  ignored: InstallationSettingKey[];
  /** Settings whose environment value their schema refuses; left untouched. */
  invalid: InstallationSettingKey[];
  /** Areas whose final import this run completes: to be marked as imported. */
  completed: InstallationSettingArea[];
}

/**
 * Decides what the import does for each setting.
 *
 * @remarks
 * A setting is settled once it was saved in the app (`user`), imported for
 * good (`imported`), or once its area is marked as imported: the store
 * decides it, nothing is written or removed for it any more, and a variable
 * that says otherwise is ignored (and reported by a build that reads the
 * store). Until then:
 *
 * - while the area's readers still read the configuration, the store
 *   mirrors the environment: a value that differs from the default is
 *   copied with the source `environment`, and a copy whose variable is back
 *   to the default is removed. Both readers of the value agree at any time;
 * - once the area is read from the store, the value is taken one last time,
 *   with the source `imported`, and the area is marked as imported. The mark
 *   is what ends the import: a setting that moved at its default, or whose
 *   imported value was reset in the app, has no row, and a variable set (or
 *   still set) afterwards must not come back. The mark holds for every
 *   build: one that still reads the configuration (a rollback, the older
 *   servers of a rolling update) neither copies nor removes anything in a
 *   marked area, or the next start of a newer build would import again.
 *
 * A value equal to the default is never stored. Compose passes every
 * variable with its default, so this is also what tells "set by the
 * operator" from "not set".
 * @param input - The values the environment gives, the stored rows, the
 *   areas read from the store and the areas already marked as imported.
 * @returns The rows to write and remove, the areas to mark and the settings to report.
 */
export function planEnvironmentImport(input: {
  environment: InstallationSettings;
  stored: ReadonlyMap<InstallationSettingKey, Pick<StoredInstallationSetting, 'value' | 'source'>>;
  served: ReadonlySet<InstallationSettingArea>;
  imported: ReadonlySet<InstallationSettingArea>;
}): EnvironmentImportPlan {
  const plan: EnvironmentImportPlan = {
    writes: [],
    deletes: [],
    ignored: [],
    invalid: [],
    completed: [...input.served].filter((area) => !input.imported.has(area)),
  };
  for (const key of INSTALLATION_SETTING_KEYS) {
    const definition = installationSettingDefinition(key);
    const served = input.served.has(definition.area);
    const row = input.stored.get(key);
    const settled =
      input.imported.has(definition.area) || (row !== undefined && row.source !== 'environment');
    const parsed = definition.schema.safeParse(input.environment[key]);
    if (!parsed.success) {
      if (!settled) plan.invalid.push(key);
      continue;
    }
    const value: unknown = parsed.data;
    const isDefault = sameSettingValue(value, definition.defaultValue);
    if (settled) {
      const inEffect = row === undefined ? definition.defaultValue : row.value;
      if (served && !isDefault && !sameSettingValue(value, inEffect)) plan.ignored.push(key);
      continue;
    }
    if (isDefault) {
      if (row !== undefined) plan.deletes.push(key);
      continue;
    }
    const source: InstallationSettingSource = served ? 'imported' : 'environment';
    if (row === undefined || row.source !== source || !sameSettingValue(value, row.value)) {
      plan.writes.push({ key, value, source });
    }
  }
  return plan;
}

/** What one run of the import did. */
export interface EnvironmentImportResult {
  /** Settings whose copy of the environment was written or refreshed. */
  mirrored: InstallationSettingKey[];
  /** Settings taken from the environment for good at this run. */
  imported: InstallationSettingKey[];
  /** Settings whose copy was removed: their variable is back to its default. */
  cleared: InstallationSettingKey[];
  /** Settings whose variable differs from the stored value and is ignored. */
  ignored: InstallationSettingKey[];
  /** Settings whose environment value their schema refused. */
  invalid: InstallationSettingKey[];
  /** Areas marked as imported at this run: their variables are ignored from now on. */
  completed: InstallationSettingArea[];
}

/** How one run of the import is told to behave. */
export interface EnvironmentImportOptions {
  /** Areas read from the store; the areas' own declarations by default. */
  served?: ReadonlySet<InstallationSettingArea>;
  /**
   * Longest wait for a lock, in milliseconds: the settings lock another
   * writer holds, or a lock on the tables.
   */
  lockTimeoutMs?: number;
  /** Longest run of one statement, in milliseconds. */
  statementTimeoutMs?: number;
}

/** Default of {@link EnvironmentImportOptions.lockTimeoutMs}: another server's import takes milliseconds. */
export const IMPORT_LOCK_TIMEOUT_MS = 5000;

/** Default of {@link EnvironmentImportOptions.statementTimeoutMs}. */
export const IMPORT_STATEMENT_TIMEOUT_MS = 10_000;

/**
 * Brings the settings tables in line with the server's environment, in one
 * transaction: see {@link planEnvironmentImport} for the rule.
 *
 * @remarks
 * Safe with several servers starting at once: they take the same lock, and
 * a second run finds nothing left to do. A final import is recorded as one
 * `settings.environment_import` audit event naming the settings and their
 * variables, never the values.
 *
 * The transaction sets its own lock and statement timeouts (the pool has
 * none): the import runs before the server listens, so it must fail rather
 * than wait for a session that keeps a lock on the tables.
 * @param db - Database handle; the import runs in its own transaction.
 * @param config - The validated configuration of this server.
 * @param options - Areas read from the store and timeouts.
 * @returns What changed.
 * @throws Error when the database refuses a statement or a lock is not
 *   granted in time; nothing is written then.
 */
export async function importEnvironmentSettings(
  db: Db,
  config: AppConfig,
  options: EnvironmentImportOptions = {},
): Promise<EnvironmentImportResult> {
  const served = options.served ?? areasServedFromStore();
  const lockTimeout = String(options.lockTimeoutMs ?? IMPORT_LOCK_TIMEOUT_MS);
  const statementTimeout = String(options.statementTimeoutMs ?? IMPORT_STATEMENT_TIMEOUT_MS);
  const environment = environmentSettings(config);
  return db.transaction().execute(async (tx) => {
    await sql`
      select set_config('lock_timeout', ${lockTimeout}, true),
        set_config('statement_timeout', ${statementTimeout}, true)
    `.execute(tx);
    await lockInstallationSettings(tx);
    const stored = await readStoredInstallationSettings(tx);
    const plan = planEnvironmentImport({
      environment,
      stored,
      served,
      imported: await readImportedAreas(tx),
    });
    for (const { key, value, source } of plan.writes) {
      await storeInstallationSettingRow(tx, key, value, source, null);
    }
    for (const key of plan.deletes) await removeInstallationSettingRow(tx, key);
    for (const area of plan.completed) await markAreaImported(tx, area);
    const imported = plan.writes.filter(({ source }) => source === 'imported').map(keyOf);
    if (imported.length > 0) {
      await insertAuditEvent(tx, {
        action: 'settings.environment_import',
        actor: SYSTEM_ACTOR,
        target: { kind: 'instance', id: null },
        outcome: 'success',
        metadata: { settings: imported, variables: imported.map(variableOf) },
      });
    }
    return {
      mirrored: plan.writes.filter(({ source }) => source === 'environment').map(keyOf),
      imported,
      cleared: plan.deletes,
      ignored: plan.ignored,
      invalid: plan.invalid,
      completed: plan.completed,
    };
  });
}

function keyOf({ key }: { key: InstallationSettingKey }): InstallationSettingKey {
  return key;
}

function variableOf(key: InstallationSettingKey): string {
  // A setting without a variable never differs from its default here, so it
  // is never named; its key stands in all the same.
  return installationSettingDefinition(key).legacyVariable ?? key;
}

function described(keys: readonly InstallationSettingKey[]): { variable: string; page: string }[] {
  return keys.map((key) => ({
    variable: variableOf(key),
    page: `Settings › ${installationSettingDefinition(key).page}`,
  }));
}

/**
 * Runs the import at start-up and says what it did, without ever stopping
 * the server.
 *
 * @remarks
 * A failed import is logged and retried at the next start. Until then the
 * environment stays in effect: a reader that still reads the configuration
 * is not concerned, and a reader of the store keeps the copy an earlier
 * start made. Messages name variables and pages, never values.
 * @param db - Database handle, after the migrations.
 * @param config - The validated configuration of this server.
 * @param logger - Logger of the settings component.
 * @param options - Areas read from the store and timeouts.
 * @returns What changed, or null when the import failed.
 */
export async function runEnvironmentImport(
  db: Db,
  config: AppConfig,
  logger: Pick<JsonLogger, 'info' | 'warn'>,
  options: EnvironmentImportOptions = {},
): Promise<EnvironmentImportResult | null> {
  let result: EnvironmentImportResult;
  try {
    result = await importEnvironmentSettings(db, config, options);
  } catch (error) {
    logger.warn(
      'settings could not be imported from the environment; the environment stays in effect and the next start tries again',
      { error: error instanceof Error ? error.message : String(error) },
    );
    return null;
  }
  if (result.mirrored.length > 0 || result.cleared.length > 0) {
    logger.info('settings copied from the environment, which still decides them', {
      copied: result.mirrored.map(variableOf),
      cleared: result.cleared.map(variableOf),
    });
  }
  if (result.completed.length > 0) {
    logger.info('settings areas now read from the store: their variables are ignored from now on', {
      areas: result.completed,
    });
  }
  if (result.imported.length > 0) {
    logger.warn(
      'settings imported from the environment: they are now changed in the app, and these variables can be removed',
      { settings: described(result.imported) },
    );
  }
  if (result.ignored.length > 0) {
    logger.warn(
      'environment variables ignored: their settings are changed in the app and hold another value',
      { settings: described(result.ignored) },
    );
  }
  if (result.invalid.length > 0) {
    logger.warn('environment values not accepted as settings; nothing was copied for them', {
      variables: result.invalid.map(variableOf),
    });
  }
  return result;
}
