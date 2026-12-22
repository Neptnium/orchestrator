import {
  type InstallationSettingArea,
  type InstallationSettingField,
  type InstallationSettingSource,
  type InstallationSettingKey,
  type InstallationSettings,
  type InstallationSettingValue,
  installationSettingDefinition,
  type Me,
} from '@app/protocol';
import { type AuditEntry, type AuditOrigin, userActor } from '../audit/audit-record.js';
import { sql } from 'kysely';
import type { DbOrTx, Tx } from '../db/database.js';
import {
  lockInstallationSettings,
  readImportedAreas,
  resetInstallationSetting,
  sameSettingValue,
  writeInstallationSetting,
} from '../settings/installation-settings-store.js';

/**
 * Reads installation settings as they are in effect, with where each value
 * comes from, for the readers of an area that moved to the store and for
 * its settings page.
 *
 * @remarks
 * A value saved in the app or imported (a row with the source `user` or
 * `imported`) decides. Without one, the store decides once the setting's
 * area is marked as imported: its default applies, so a reset in the app
 * stays effective. Before that mark, the environment still decides: the
 * first import may have failed (it never stops the server), and the server
 * must then keep running as it did before the area moved.
 * @param db - Database or transaction for the reads.
 * @param environment - What the server's environment gives each setting
 *   (the area's `fromConfig`).
 * @returns Each setting with its value, its default and its source.
 */
export async function readInstallationSettingFields<Key extends InstallationSettingKey>(
  db: DbOrTx,
  environment: Pick<InstallationSettings, Key>,
): Promise<{ [K in Key]: InstallationSettingField<InstallationSettings[K]> }> {
  const keys = Object.keys(environment) as Key[];
  const { rows, imported } = await readRowsAndMarks(db, keys);
  const fields: Partial<Record<Key, InstallationSettingField<unknown>>> = {};
  for (const key of keys) {
    const { area, defaultValue, schema } = installationSettingDefinition(key);
    const row = rows.get(key);
    // A value its schema refuses (a newer version's, or written by hand) counts as no row.
    const parsed = row === undefined ? undefined : schema.safeParse(row.value);
    const stored = parsed?.success === true && row !== undefined ? row : undefined;
    const decided = stored?.source === 'user' || stored?.source === 'imported';
    if (decided || imported.has(area)) {
      fields[key] = {
        value: parsed?.success === true ? parsed.data : defaultValue,
        defaultValue,
        source: stored?.source ?? 'default',
      };
    } else {
      const value = environment[key];
      fields[key] = {
        value,
        defaultValue,
        source: sameSettingValue(value, defaultValue) ? 'default' : 'environment',
      };
    }
  }
  return fields as { [K in Key]: InstallationSettingField<InstallationSettings[K]> };
}

/**
 * Reads the rows of some settings and the areas marked as imported in one
 * statement, so they come from one moment.
 *
 * @remarks
 * Two statements could straddle another server's import (its rows and its
 * mark commit together): the old rows with the new mark would make the
 * defaults apply instead of the environment's or the imported values.
 * @param db - Database or transaction.
 * @param keys - The settings.
 * @returns The stored rows by key, and the marked areas.
 */
async function readRowsAndMarks(
  db: DbOrTx,
  keys: readonly InstallationSettingKey[],
): Promise<{
  rows: Map<InstallationSettingKey, { value: unknown; source: InstallationSettingSource }>;
  imported: Set<InstallationSettingArea>;
}> {
  const { rows } = await sql<{
    key: InstallationSettingKey | null;
    value: unknown;
    source: InstallationSettingSource | null;
    area: InstallationSettingArea | null;
  }>`
    select key, value, source, null::text as area
      from installation_settings
     where key in (${sql.join(keys)})
    union all
    select null, null, null, area
      from installation_settings_imports
  `.execute(db);
  const stored = new Map<
    InstallationSettingKey,
    { value: unknown; source: InstallationSettingSource }
  >();
  const imported = new Set<InstallationSettingArea>();
  for (const row of rows) {
    if (row.area !== null) imported.add(row.area);
    else if (row.key !== null && row.source !== null) {
      stored.set(row.key, { value: row.value, source: row.source });
    }
  }
  return { rows: stored, imported };
}

/** One change a settings page saves: a new value, or `null` for the default. */
export type InstallationSettingChange = {
  [Key in InstallationSettingKey]: { key: Key; value: InstallationSettingValue<Key> | null };
}[InstallationSettingKey];

/**
 * Saves the changes of a settings page. The caller runs it in the
 * transaction that records {@link settingsUpdateAudit}.
 *
 * @remarks
 * The caller has checked that the user may change the settings and parsed
 * each value with the route's own limits. A reset removes the setting's row
 * once its area is imported. Before that, the environment would decide
 * again without a row, so the default is saved as the admin's value instead
 * (the import never overrides a value saved in the app). The settings lock
 * is taken first, so another server's import cannot commit in between.
 * @param tx - The transaction.
 * @param userId - The administrator saving.
 * @param changes - The settings to change.
 * @throws ZodError when a setting's schema refuses its value (the route's
 *   own schema should have refused it first).
 */
export async function saveInstallationSettings(
  tx: Tx,
  userId: string,
  changes: readonly InstallationSettingChange[],
): Promise<void> {
  await lockInstallationSettings(tx);
  const imported = await readImportedAreas(tx);
  for (const change of changes) {
    const { area, defaultValue } = installationSettingDefinition(change.key);
    if (change.value !== null) {
      await writeInstallationSetting(tx, change.key, change.value, userId);
    } else if (imported.has(area)) {
      await resetInstallationSetting(tx, change.key);
    } else {
      await writeInstallationSetting(tx, change.key, defaultValue as never, userId);
    }
  }
}

/**
 * The `settings.update` audit event of a settings page's changes: it names
 * the settings and those put back to their default, never their values.
 *
 * @param user - The administrator saving.
 * @param origin - Where the request came from.
 * @param changes - The settings changed.
 * @returns The audit entry.
 */
export function settingsUpdateAudit(
  user: Me,
  origin: AuditOrigin,
  changes: readonly InstallationSettingChange[],
): AuditEntry {
  return {
    action: 'settings.update',
    actor: userActor(user),
    target: { kind: 'instance', id: null },
    outcome: 'success',
    origin,
    organizationId: null,
    metadata: {
      settings: changes.map(({ key }) => key),
      reset: changes.filter(({ value }) => value === null).map(({ key }) => key),
    },
  };
}
