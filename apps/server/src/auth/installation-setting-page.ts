import {
  type InstallationSettingField,
  type InstallationSettingKey,
  type InstallationSettingValue,
  installationSettingDefinition,
  type Me,
} from '@app/protocol';
import { type AuditEntry, type AuditOrigin, userActor } from '../audit/audit-record.js';
import type { Tx } from '../db/database.js';
import {
  type InstallationSettingsSnapshot,
  resetInstallationSetting,
  writeInstallationSetting,
} from '../settings/installation-settings-store.js';

/**
 * Gives one installation setting as a settings page shows it.
 * @param snapshot - One read of the installation settings.
 * @param key - The setting.
 * @returns Its value in effect, its default, and where the value comes from:
 *   `default` when no row holds it or its row was refused by its schema.
 */
export function installationSettingField<Key extends InstallationSettingKey>(
  snapshot: InstallationSettingsSnapshot,
  key: Key,
): InstallationSettingField<InstallationSettingValue<Key>> {
  const row = snapshot.stored.get(key);
  return {
    value: snapshot.values[key],
    defaultValue: installationSettingDefinition(key).defaultValue as InstallationSettingValue<Key>,
    source: row === undefined || snapshot.invalid.includes(key) ? 'default' : row.source,
  };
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
