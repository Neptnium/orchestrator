import type { ShotGroup } from '../../../scripts/shots';
import { killSwitchMember, killSwitchOwner } from '../../../test/fixtures/v2/kill-switch/fixtures';
import { project } from '../../../test/fixtures/v2/shared/project';

const route = `/projects/${project.id}/board`;
const button = '#kill-switch-button';
const banner = 'section[aria-label="Agents stopped"]';
const owner = { organizationAccount: killSwitchOwner };
const member = { organizationAccount: killSwitchMember };

export default [
  {
    order: 146,
    shots: [
      { route, name: 'kill-switch-button', fullPage: false, mock: owner, waitFor: button },
      // Home on a phone: the compact control leaves the wordmark its room.
      { route: '/', name: 'kill-switch-home', fullPage: false, mock: owner, waitFor: button },
      {
        route,
        name: 'kill-switch-dialog',
        fullPage: false,
        mock: owner,
        clicks: [button],
        waitForAfter: 'text=This interrupts 7 running turns',
      },
      {
        route,
        name: 'kill-switch-dialog-filled',
        fullPage: false,
        mock: owner,
        clicks: [button],
        fills: [
          ['input[autocomplete="off"]', 'Platform Studio'],
          ['textarea', 'A deploy key leaked in a public log: rotating it.'],
        ],
        waitForAfter: 'text=This interrupts 7 running turns',
      },
      {
        route,
        name: 'kill-switch-banner-member',
        fullPage: false,
        mock: { ...member, killSwitch: 'engaged' },
        waitFor: banner,
      },
      {
        route,
        name: 'kill-switch-banner-admin',
        fullPage: false,
        mock: { ...owner, killSwitch: 'engaged' },
        waitFor: banner,
      },
      {
        route,
        name: 'kill-switch-banner-settling',
        fullPage: false,
        mock: { ...owner, killSwitch: 'settling' },
        waitFor: banner,
      },
      {
        route,
        name: 'kill-switch-banner-long',
        fullPage: false,
        mock: { ...owner, killSwitch: 'long' },
        waitFor: banner,
      },
      {
        route,
        name: 'kill-switch-resume',
        fullPage: false,
        mock: { ...owner, killSwitch: 'engaged' },
        clicks: [`${banner} button`],
        waitForAfter: 'text=Nothing restarts on its own',
      },
    ],
  },
] satisfies ShotGroup[];
