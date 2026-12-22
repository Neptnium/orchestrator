import type { InstallationSettingArea, InstallationSettings } from '@app/protocol';
import type { AppConfig } from '../../config/config.js';
import { agentsArea } from './agents.js';
import type { InstallationSettingsArea } from './area.js';
import { dataArea } from './data.js';
import { networkArea } from './network.js';
import { sandboxesArea } from './sandboxes.js';
import { signInArea } from './sign-in.js';

/** Every area of the installation settings, by name. */
export const INSTALLATION_SETTINGS_AREAS: {
  readonly [Area in InstallationSettingArea]: InstallationSettingsArea<Area>;
} = {
  signIn: signInArea,
  sandboxes: sandboxesArea,
  network: networkArea,
  data: dataArea,
  agents: agentsArea,
};

/**
 * Lists the areas whose readers read the store.
 * @returns The areas with `servedFromStore` set.
 */
export function areasServedFromStore(): Set<InstallationSettingArea> {
  return new Set(
    Object.values(INSTALLATION_SETTINGS_AREAS)
      .filter((area) => area.servedFromStore)
      .map((area) => area.area),
  );
}

/**
 * Gives every installation setting the value the server's environment sets:
 * what the server runs with while an area is not read from the store, and
 * what the import copies.
 * @param config - The validated configuration.
 * @returns One value per setting, defaults included.
 */
export function environmentSettings(config: AppConfig): InstallationSettings {
  return {
    ...signInArea.fromConfig(config),
    ...sandboxesArea.fromConfig(config),
    ...networkArea.fromConfig(config),
    ...dataArea.fromConfig(config),
    ...agentsArea.fromConfig(config),
  };
}
