import {
  type InstallationSettingArea,
  type InstallationSettingKey,
  type InstallationSettingSource,
  type InstallationSettingValue,
  type InstallationSettings,
  INSTALLATION_SETTING_AREAS,
  INSTALLATION_SETTING_KEYS,
  defaultInstallationSettings,
  installationSettingDefinition,
  isInstallationSettingKey,
} from '@app/protocol';
import { type ColumnType, sql } from 'kysely';
import type { DbOrTx, Tx } from '../db/database.js';
import type { GeneratedTimestamp } from '../db/schema.js';

/**
 * Table `installation_settings`: one row per setting that has a value. A
 * setting without a row has the default of its definition
 * (`INSTALLATION_SETTINGS` in the protocol package).
 */
export interface InstallationSettingsTable {
  /** Key of the setting, `<area>.<name>`. */
  key: string;
  /** The value as JSON, written as JSON text. */
  value: ColumnType<unknown, string, string>;
  /** Where the value came from. */
  source: InstallationSettingSource;
  /** The administrator who saved it, or null for the environment or a deleted account. */
  updated_by: string | null;
  updated_at: GeneratedTimestamp;
}

/**
 * Table `installation_settings_imports`: the areas whose values were taken
 * from the environment for good. A row outlives the settings of its area.
 */
export interface InstallationSettingsImportsTable {
  /** One of the protocol's `INSTALLATION_SETTING_AREAS`. */
  area: string;
  imported_at: GeneratedTimestamp;
}

/** A stored value as the table holds it, before its schema checked it. */
export interface StoredInstallationSetting {
  /** The stored JSON value. */
  value: unknown;
  /** Where the value came from. */
  source: InstallationSettingSource;
  /** When the row was last written. */
  updatedAt: Date;
  /** The administrator who saved it, or null. */
  updatedBy: string | null;
}

/** The settings of the installation as one read of the table gives them. */
export interface InstallationSettingsSnapshot {
  /** Every setting: its stored value, or its default. */
  values: InstallationSettings;
  /** The rows behind the values, for the settings that have one. */
  stored: ReadonlyMap<InstallationSettingKey, StoredInstallationSetting>;
  /**
   * Settings whose stored value their schema refuses (a row written by a
   * newer version, or by hand). `values` has their default.
   */
  invalid: readonly InstallationSettingKey[];
}

/**
 * Compares two setting values as JSON, whatever the order of object keys.
 * @param left - A JSON value.
 * @param right - Another JSON value.
 * @returns True when both hold the same data.
 */
export function sameSettingValue(left: unknown, right: unknown): boolean {
  return canonicalJson(left) === canonicalJson(right);
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, entry: unknown) =>
    entry !== null && typeof entry === 'object' && !Array.isArray(entry)
      ? Object.fromEntries(
          Object.entries(entry as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1)),
        )
      : entry,
  );
}

/**
 * Takes the lock that serializes every writer of the settings tables (the
 * import of each starting server, a save or a reset from the app), until
 * the transaction ends.
 * @param tx - The transaction that will write.
 */
export async function lockInstallationSettings(tx: Tx): Promise<void> {
  await sql`select pg_advisory_xact_lock(hashtextextended('installation_settings', 0))`.execute(tx);
}

/**
 * Runs a change of the settings tables under {@link lockInstallationSettings}:
 * in the caller's transaction when it has one, in a new one otherwise.
 *
 * @remarks
 * The import reads the rows, decides, then writes. Without the lock a save
 * committed in between would be overwritten by what the import decided from
 * the older row.
 * @param db - Database or transaction.
 * @param change - The statements to run with the lock held.
 * @returns What `change` returns.
 */
async function withSettingsLock<Result>(
  db: DbOrTx,
  change: (tx: Tx) => Promise<Result>,
): Promise<Result> {
  const locked = async (tx: Tx): Promise<Result> => {
    await lockInstallationSettings(tx);
    return change(tx);
  };
  return db.isTransaction ? locked(db as Tx) : db.transaction().execute(locked);
}

/**
 * Reads the rows of the settings this build knows, as stored.
 *
 * @remarks
 * Rows with an unknown key are left out: they belong to a newer version
 * whose server shares the database, and are kept for it.
 * @param db - Database or transaction for the read.
 * @returns The rows by key.
 */
export async function readStoredInstallationSettings(
  db: DbOrTx,
): Promise<Map<InstallationSettingKey, StoredInstallationSetting>> {
  const rows = await db.selectFrom('installation_settings').selectAll().execute();
  const stored = new Map<InstallationSettingKey, StoredInstallationSetting>();
  for (const row of rows) {
    if (!isInstallationSettingKey(row.key)) continue;
    stored.set(row.key, {
      value: row.value,
      source: row.source,
      updatedAt: row.updated_at,
      updatedBy: row.updated_by,
    });
  }
  return stored;
}

/**
 * Reads every installation setting in one query: the stored value where
 * there is one, the default otherwise.
 *
 * @remarks
 * Postgres is the source of truth and nothing is cached here: a caller that
 * needs settings and other rows in one consistent view passes its
 * transaction. A stored value its schema refuses never fails the read; the
 * setting falls back to its default and is listed in `invalid`.
 * @param db - Database or transaction for the read.
 * @returns The values, the rows behind them and the refused ones.
 */
export async function readInstallationSettings(db: DbOrTx): Promise<InstallationSettingsSnapshot> {
  const stored = await readStoredInstallationSettings(db);
  const values = defaultInstallationSettings() as Record<InstallationSettingKey, unknown>;
  const invalid: InstallationSettingKey[] = [];
  for (const key of INSTALLATION_SETTING_KEYS) {
    const row = stored.get(key);
    if (row === undefined) continue;
    const parsed = installationSettingDefinition(key).schema.safeParse(row.value);
    if (parsed.success) values[key] = parsed.data;
    else invalid.push(key);
  }
  return { values: values as InstallationSettings, stored, invalid };
}

/**
 * Saves a setting from the app. The environment variable it replaced no
 * longer has a say from then on.
 *
 * @remarks
 * The caller checks the administrator's permission and records the
 * `settings.update` audit event, in the same transaction when it has one.
 * @param db - Database or transaction for the write.
 * @param key - The setting.
 * @param value - Its new value.
 * @param userId - The administrator saving it.
 * @returns The value as stored, after its schema normalized it.
 * @throws ZodError when the setting's schema refuses the value.
 */
export async function writeInstallationSetting<Key extends InstallationSettingKey>(
  db: DbOrTx,
  key: Key,
  value: InstallationSettingValue<Key>,
  userId: string,
): Promise<InstallationSettingValue<Key>> {
  const parsed = installationSettingDefinition(key).schema.parse(value);
  await withSettingsLock(db, (tx) => storeInstallationSettingRow(tx, key, parsed, 'user', userId));
  return parsed as InstallationSettingValue<Key>;
}

/**
 * Removes a setting's stored value: the setting is back to its default.
 * Once the setting's area has moved to the store, its environment variable
 * stays ignored: the area is still marked as imported.
 * @param db - Database or transaction for the write.
 * @param key - The setting.
 * @returns Whether a row was removed.
 */
export async function resetInstallationSetting(
  db: DbOrTx,
  key: InstallationSettingKey,
): Promise<boolean> {
  return withSettingsLock(db, (tx) => removeInstallationSettingRow(tx, key));
}

/**
 * Deletes a setting's row. The caller holds {@link lockInstallationSettings}.
 * @param tx - The locked transaction.
 * @param key - The setting.
 * @returns Whether a row was removed.
 */
export async function removeInstallationSettingRow(
  tx: Tx,
  key: InstallationSettingKey,
): Promise<boolean> {
  const result = await tx
    .deleteFrom('installation_settings')
    .where('key', '=', key)
    .executeTakeFirst();
  return result.numDeletedRows > 0n;
}

/**
 * Writes a setting's row, whatever its source. The caller holds
 * {@link lockInstallationSettings}; the app saves through
 * {@link writeInstallationSetting}.
 * @param tx - The locked transaction.
 * @param key - The setting.
 * @param value - A value its schema accepted.
 * @param source - Where the value comes from.
 * @param userId - The administrator, or null for the environment.
 */
export async function storeInstallationSettingRow(
  tx: Tx,
  key: InstallationSettingKey,
  value: unknown,
  source: InstallationSettingSource,
  userId: string | null,
): Promise<void> {
  const row = {
    value: JSON.stringify(value),
    source,
    updated_by: userId,
    updated_at: sql<Date>`now()`,
  };
  await tx
    .insertInto('installation_settings')
    .values({ key, ...row })
    .onConflict((conflict) => conflict.column('key').doUpdateSet(row))
    .execute();
}

/**
 * Reads the areas whose values were taken from the environment for good.
 * @param db - Database or transaction for the read.
 * @returns The areas this build knows among the marked ones.
 */
export async function readImportedAreas(db: DbOrTx): Promise<Set<InstallationSettingArea>> {
  const rows = await db.selectFrom('installation_settings_imports').select('area').execute();
  const marked = new Set(rows.map(({ area }) => area));
  return new Set(INSTALLATION_SETTING_AREAS.filter((area) => marked.has(area)));
}

/**
 * Marks an area as imported: from now on its environment variables are
 * ignored, whether or not its settings have a row. The caller holds
 * {@link lockInstallationSettings}.
 * @param tx - The locked transaction.
 * @param area - The area whose final import just ran.
 */
export async function markAreaImported(tx: Tx, area: InstallationSettingArea): Promise<void> {
  await tx
    .insertInto('installation_settings_imports')
    .values({ area })
    .onConflict((conflict) => conflict.column('area').doNothing())
    .execute();
}
