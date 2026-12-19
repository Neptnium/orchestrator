import type { ShotGroup } from '../../../scripts/shots';
import { organizationAccount } from '../../../test/fixtures/v2/organizations/data';
import { organizationKeys, richRoster, sampleGrants, syncedDirectory } from './fixtures';

const me = organizationAccount('owner', true);
const roster = richRoster(me);
const mock = {
  organizationAccount: me,
  organizationMembers: roster,
  organizationInvitations: [],
  directoryStatus: syncedDirectory,
  organizationAgentKeys: organizationKeys,
  repositoryGrants: sampleGrants,
};
const route = '/settings/organization/members';
const table = 'table[aria-label="Members"]';

export default [
  {
    order: 136,
    shots: [
      { name: 'admin-members', route, mock, waitFor: table, fullPage: true },
      {
        name: 'admin-members-agents',
        route,
        mock,
        waitFor: table,
        clicks: ['[role="tab"]:has-text("Agents")'],
        waitForAfter: 'text=Repository grants',
        fullPage: true,
      },
      {
        name: 'admin-members-invite',
        route,
        mock,
        waitFor: table,
        clicks: ['button:has-text("Invite")'],
      },
      {
        name: 'admin-members-removed',
        route,
        mock: {
          ...mock,
          organizationMembers: roster.map((person) =>
            person.email === 'sam@example.com' ? { ...person, disabled: true } : person,
          ),
        },
        waitFor: table,
        clicks: ['button[aria-label^="Show:"]', '[role^="menuitem"]:has-text("Removed")'],
      },
      {
        name: 'admin-members-row-menu',
        route,
        mock,
        waitFor: table,
        clicks: ['button[aria-label="Actions for sam@example.com"]'],
      },
      {
        name: 'admin-member-remove',
        route: `${route}/${roster[1]?.userId ?? ''}`,
        mock,
        waitFor: 'text=Retry failed webhooks',
        clicks: ['button:has-text("Remove from organization")'],
        fills: [['input[autocomplete="off"]', 'omar@example.com']],
      },
      {
        name: 'admin-member-detail',
        route: `${route}/${roster[1]?.userId ?? ''}`,
        mock,
        waitFor: 'text=Retry failed webhooks',
        fullPage: true,
      },
    ],
  },
] satisfies ShotGroup[];
