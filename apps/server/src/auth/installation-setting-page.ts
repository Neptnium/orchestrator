import {
  type InstallationSettingField,
  type InstallationSettingKey,
  type InstallationSettings,
  type InstallationSettingValue,
  installationSettingDefinition,
  type Me,
} from '@app/protocol';
import { type AuditEntry, type AuditOrigin, userActor } from '../audit/audit-record.js';
import type { DbOrTx, Tx } from '../db/database.js';
import {
  readImportedAreas,
  readInstallationSettings,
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
  const snapshot = await readInstallationSettings(db);
  const imported = await readImportedAreas(db);
  const fields: Partial<Record<Key, InstallationSettingField<unknown>>> = {};
  for (const key of Object.keys(environment) as Key[]) {
    const { area, defaultValue } = installationSettingDefinition(key);
    const row = snapshot.stored.get(key);
    const stored = row !== undefined && !snapshot.invalid.includes(key) ? row : undefined;
    const decided = stored?.source === 'user' || stored?.source === 'imported';
    if (decided || imported.has(area)) {
      fields[key] = {
        value: snapshot.values[key],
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
 * each value with the route's own limits.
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
  for (const change of changes) {
    if (change.value === null) await resetInstallationSetting(tx, change.key);
    else await writeInstallationSetting(tx, change.key, change.value, userId);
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
