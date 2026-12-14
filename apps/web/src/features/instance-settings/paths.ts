/** Default account settings page. The other settings URLs are unchanged. */
export const ACCOUNT_SETTINGS_PATH = '/settings';

/**
 * Whether a signed-in location belongs to the settings workspace.
 * @param pathname - Router pathname.
 * @returns True for the account page and its sibling settings pages.
 */
export function isSettingsPath(pathname: string): boolean {
  return pathname === ACCOUNT_SETTINGS_PATH || pathname.startsWith(`${ACCOUNT_SETTINGS_PATH}/`);
}
