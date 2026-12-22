import {
  type InstallationSettingField,
  type InstallationSettingKey,
  installationSettingDefinition,
} from '@app/protocol';
import type { InheritedSource } from '../../ui/InheritedField';

/**
 * Where an installation setting's default comes from, for the line under
 * its field: the server's built-in value. No page sets it.
 *
 * @param value - The default as shown ("Off", "30 days").
 * @returns The inherited source.
 */
export function serverDefault(value: string): InheritedSource {
  return { label: 'Server default', value };
}

/**
 * Says where a value set for an installation setting came from, when it was
 * not saved in this page: the environment variable it was imported from.
 *
 * @param key - The setting.
 * @param field - The setting as the server returned it.
 * @returns The sentence, or undefined when the value is the default or was
 *   saved in the app.
 */
export function settingOrigin<Value>(
  key: InstallationSettingKey,
  field: InstallationSettingField<Value>,
): string | undefined {
  const variable = installationSettingDefinition(key).legacyVariable;
  switch (field.source) {
    case 'imported':
      return `Imported from ${variable} when this setting moved to the app.`;
    case 'environment':
      return `Set by ${variable} in the server's environment.`;
    case 'default':
    case 'user':
      return undefined;
  }
}
