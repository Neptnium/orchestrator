import { BUDGETS_SETTINGS_PAGE_PATH } from '@app/protocol';
import type { ShotGroup } from '../../../scripts/shots';
import { organizationAccount, team } from '../../../test/fixtures/v2/organizations/data';
import { projectRecord } from '../../../test/fixtures/v2/shared/project';
import { composerSessionBySlug } from '../../../test/fixtures/v2/session/composer/data';
import { INFO_SESSION_ID } from '../../../test/fixtures/v2/session/panels/info/data';
import { fixtureId } from '../../../test/fixtures/v2/shared/ids';
import { fixtureSessionPath } from '../../../test/fixtures/v2/shared/sessions';

const owner = {
  organizationAccount: organizationAccount('owner', true),
  sampleProject: { ...projectRecord(), organizationId: team.id },
};
const loaded = '[aria-labelledby="usage-breakdown"] table';
const tab = (name: string) => `role=tab[name="${name}"]`;

/** A member of the organization who reads another member's session. */
const teammate = { ...organizationAccount('member'), id: fixtureId(1, 170) };

export default [
  {
    order: 136,
    shots: [
      {
        name: 'admin-usage',
        route: BUDGETS_SETTINGS_PAGE_PATH,
        mock: owner,
        waitFor: loaded,
      },
      {
        name: 'admin-usage-limits',
        route: BUDGETS_SETTINGS_PAGE_PATH,
        mock: owner,
        waitFor: loaded,
        hover: 'role=button[name="Edit limits of Team API key"] >> nth=-1',
      },
      {
        name: 'admin-usage-accounts',
        route: BUDGETS_SETTINGS_PAGE_PATH,
        mock: owner,
        waitFor: loaded,
        clicks: [tab('Agent accounts')],
        waitForAfter: '[data-usage-plan]',
        hover: '#usage-breakdown-table tbody tr:last-child',
      },
      {
        name: 'admin-usage-drill-down',
        route: BUDGETS_SETTINGS_PAGE_PATH,
        mock: owner,
        waitFor: loaded,
        clicks: ['role=button[name="Alex Moreau"]'],
        waitForAfter: 'role=tab[name="Projects"][selected=true]',
        hover: '#usage-breakdown-table tbody tr:last-child',
      },
      {
        name: 'admin-usage-limit-dialog',
        route: BUDGETS_SETTINGS_PAGE_PATH,
        mock: owner,
        waitFor: loaded,
        clicks: ['role=button[name="Edit limits of Alex Moreau"]'],
        waitForAfter: 'role=dialog',
      },
      {
        name: 'admin-usage-long',
        route: BUDGETS_SETTINGS_PAGE_PATH,
        mock: { ...owner, usageInsights: 'long' },
        waitFor: loaded,
        clicks: [tab('Models')],
        hover: '#usage-breakdown-table tbody tr:last-child',
      },
      {
        name: 'admin-usage-empty',
        route: BUDGETS_SETTINGS_PAGE_PATH,
        mock: { ...owner, usageInsights: 'empty' },
        waitFor: '[data-usage-empty]',
      },
      {
        name: 'composer-usage-limit-warning',
        route: fixtureSessionPath('santa-badge'),
        mock: { usageLimitBanner: 'warning' },
        waitFor: '[data-usage-limit-banner]',
      },
      {
        name: 'composer-usage-limit-exceeded',
        route: fixtureSessionPath('santa-badge'),
        mock: { usageLimitBanner: 'exceeded' },
        waitFor: '[data-usage-limit-banner]',
      },
      {
        name: 'usage-alert-notifications',
        route: `/projects/${projectRecord().id}/board`,
        mock: { ...owner, notifications: 'usage' },
        clicks: ['button[aria-label^="Notifications"]'],
        waitForAfter: 'text=Usage forecast over a monthly limit',
      },
      {
        name: 'composer-usage-limit-refused',
        route: `/sessions/${composerSessionBySlug('composer-codex').detail.id}`,
        mock: { usageLimitBanner: 'exceeded', promptRefusal: 'usage_limit' },
        // Types a message and sends it once the composer is there.
        initScript: () => {
          const timer = setInterval(() => {
            const box = document.querySelector('textarea');
            const send = Array.from(document.querySelectorAll('button')).find(
              (button) => button.getAttribute('aria-label') === 'Send',
            );
            if (box === null || send === undefined) return;
            clearInterval(timer);
            const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value');
            setter?.set?.call(box, 'One more change');
            box.dispatchEvent(new Event('input', { bubbles: true }));
            setTimeout(() => {
              send.click();
            }, 200);
          }, 100);
        },
        waitFor: '[data-usage-limit-banner]',
      },
      {
        name: 'session-plan-limits-as-teammate',
        route: `/sessions/${INFO_SESSION_ID}`,
        viewports: ['desktop'],
        mock: { organizationAccount: teammate },
        storage: { 'shell.sidePanelTab': '"info"' },
        waitFor: 'section[aria-label="Account"] p',
      },
      {
        name: 'session-plan-limits-as-teammate-sheet',
        route: `/sessions/${INFO_SESSION_ID}`,
        viewports: ['mobile'],
        fullPage: false,
        mock: { organizationAccount: teammate },
        storage: { 'shell.sidePanelTab': '"info"' },
        clicks: [
          'button[aria-label="Show the session panel"]',
          'section[aria-label="Session controls"] h2 button',
        ],
      },
      {
        name: 'admin-usage-error',
        route: BUDGETS_SETTINGS_PAGE_PATH,
        mock: { ...owner, usageInsights: 'error' },
        waitFor: '[role="alert"]',
      },
    ],
  },
] satisfies ShotGroup[];
