import { AGENT_ACCOUNTS_SETTINGS_PAGE_PATH } from '@app/protocol';
import type { ShotGroup } from '../../../scripts/shots';
import {
  disconnectedDrivers,
  refreshableDrivers,
} from '../../../test/fixtures/v2/session/composer/catalog';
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
        name: 'composer-model-refresh',
        route: '/chat/new',
        fullPage: false,
        mock: { driverCatalog: refreshableDrivers },
        clicks: ['button[aria-label^="Model: "]', 'button[aria-label="Claude Code"]'],
        waitForAfter: 'button[aria-label="Refresh models for Anthropic API key"]',
      },
      {
        name: 'composer-more-models',
        route: '/chat/new',
        fullPage: false,
        mock: { driverCatalog: refreshableDrivers },
        clicks: [
          'button[aria-label^="Model: "]',
          'button[aria-label="Claude Code"]',
          'button:has-text("More models")',
        ],
        waitForAfter: '[role="listbox"][aria-label="More models"]:visible',
      },
      {
        name: 'composer-locked-driver',
        route: `/sessions/${composerSessionBySlug('composer-codex').detail.id}`,
        fullPage: false,
        mock: { driverCatalog: disconnectedDrivers },
        clicks: ['button[aria-label="Model: Codex, GPT-6.2-Sol, effort Low"]'],
        waitForAfter: '[role="listbox"][aria-label="Models"]',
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
