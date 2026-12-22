import { SIGN_IN_SETTINGS_PAGE_PATH, SSO_SETTINGS_PAGE_PATH } from '@app/protocol';
import type { ShotGroup } from '../../../scripts/shots';

const page = SSO_SETTINGS_PAGE_PATH;

// No mockup: the page reuses the instance settings' frame (source control).
export default [
  {
    order: 131,
    shots: [
      { name: 'sso', route: page, waitFor: 'ul[aria-label="Identity providers"]' },
      { name: 'sso-empty', route: page, mock: { ssoProviders: [] } },
      {
        name: 'sso-add',
        route: page,
        clicks: ['button:has-text("Add provider")'],
        fills: [
          ['input[maxlength="60"]', 'Microsoft Entra ID'],
          ['input[type="url"]', 'https://login.microsoftonline.com/your-tenant-id/v2.0'],
        ],
      },
      {
        name: 'sso-edit',
        route: page,
        viewports: ['desktop'],
        clicks: ['button:has-text("Edit")'],
      },
      {
        name: 'sso-remove',
        route: page,
        viewports: ['desktop'],
        clicks: ['button[aria-label="Remove Okta"]'],
      },
      { name: 'sso-no-key', route: page, viewports: ['desktop'], mock: { ssoEncryption: false } },
      {
        name: 'sign-in',
        route: SIGN_IN_SETTINGS_PAGE_PATH,
        fullPage: true,
        waitFor: 'ul[aria-label="Identity providers"]',
      },
      {
        name: 'sign-in-error',
        route: SIGN_IN_SETTINGS_PAGE_PATH,
        viewports: ['desktop'],
        mock: { installationSettingsState: 'failed' },
      },
    ],
  },
] satisfies readonly ShotGroup[];
