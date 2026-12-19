import type { ShotGroup } from '../../../scripts/shots';
import { taskSyncMock, taskSyncOverview } from '../../../test/fixtures/v2/task-sync/data.ts';

const admin = taskSyncMock;

export default [
  {
    order: 125,
    shots: [
      {
        name: 'task-sync',
        route: '/task-sync',
        mock: admin,
        waitFor: 'ul[aria-label="Synced issues"]',
      },
      {
        name: 'task-sync-rule-editor',
        route: '/task-sync',
        mock: admin,
        waitFor: 'ul[aria-label="Synced issues"]',
        clicks: ['button:has-text("New rule")'],
      },
      {
        name: 'task-sync-no-tracker',
        route: '/task-sync',
        mock: {
          ...admin,
          taskSyncData: { ...taskSyncOverview, tracker: null, rules: [], items: [] },
        },
      },
      {
        name: 'task-sync-reader',
        route: '/task-sync',
        waitFor: 'ul[aria-label="Synced issues"]',
        mock: { ...admin, taskSyncData: { ...taskSyncOverview, canManage: false } },
      },
    ],
  },
] satisfies ShotGroup[];
