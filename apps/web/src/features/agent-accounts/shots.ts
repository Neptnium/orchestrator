import { AGENT_ACCOUNTS_SETTINGS_PAGE_PATH } from '@app/protocol';
import type { ShotGroup } from '../../../scripts/shots';
import { disconnectedDrivers } from '../../../test/fixtures/v2/session/composer/catalog';
import { composerSessionBySlug } from '../../../test/fixtures/v2/session/composer/data';
import { project } from '../../../test/fixtures/v2/shared/project';

export default [
  {
    order: 130,
    shots: [
      {
        name: 'agent-accounts',
        route: AGENT_ACCOUNTS_SETTINGS_PAGE_PATH,
        waitFor: 'text=Anthropic API key',
      },
      {
        name: 'composer-connect-agent',
        route: `/sessions/${composerSessionBySlug('composer-codex').detail.id}`,
        fullPage: false,
        mock: { driverCatalog: disconnectedDrivers },
        clicks: ['button[aria-label="Model: Connect an agent"]'],
        waitForAfter: `a[href="${AGENT_ACCOUNTS_SETTINGS_PAGE_PATH}"]`,
      },
      {
        name: 'new-chat-connect-agent',
        route: `/projects/${project.id}/orchestrator`,
        fullPage: false,
        mock: { orchestrator: 'none', driverCatalog: disconnectedDrivers },
        waitFor: 'main a:has-text("Connect an agent")',
      },
    ],
  },
] satisfies ShotGroup[];
