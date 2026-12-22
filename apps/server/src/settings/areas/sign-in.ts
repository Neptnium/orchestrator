import type { InstallationSettingsArea } from './area.js';

/** Sign-in settings: how long a login lasts. */
export const signInArea: InstallationSettingsArea<'signIn'> = {
  area: 'signIn',
  servedFromStore: true,
  fromConfig: (config) => ({ 'signIn.sessionHours': config.sessionTtlHours }),
};
