import type { TaskSyncItem, TaskSyncOverview, TaskSyncRule } from '@app/protocol';
import type { MockApiOptions } from '../contracts.ts';
import { organizationAccount } from '../organizations/data.ts';
import { FIXTURE_NOW, fixtureId, fixtureTime } from '../shared/ids.ts';
import { project, projectRecord } from '../shared/project.ts';

const OWNER = fixtureId(1, 1);
const ISSUES = 'https://github.com/northwind/payments-api/issues';

/** Rules of the fixture project: one running, one paused with a tracker error. */
export const taskSyncRules: TaskSyncRule[] = [
  {
    id: fixtureId(110, 1),
    projectId: project.id,
    name: 'Agent-ready bugs',
    enabled: true,
    label: 'agent',
    assignee: null,
    agent: { driver: 'fake' },
    instructions: 'Fix {{issue.key}}, add a regression test and open a pull request.',
    writeBack: {
      commentOnStart: true,
      commentOnPullRequest: true,
      closeOnMerge: true,
      doneStatus: null,
    },
    pollMinutes: 15,
    createdBy: OWNER,
    createdAt: fixtureTime(10),
    updatedAt: fixtureTime(10),
    lastPolledAt: fixtureTime(115),
    lastError: null,
  },
  {
    id: fixtureId(110, 2),
    projectId: project.id,
    name: 'Ops queue for a very long rule name that has to be cut in the list',
    enabled: false,
    label: 'ops',
    assignee: 'priya',
    agent: {},
    instructions: '',
    writeBack: {
      commentOnStart: false,
      commentOnPullRequest: true,
      closeOnMerge: false,
      doneStatus: null,
    },
    pollMinutes: 60,
    createdBy: OWNER,
    createdAt: fixtureTime(20),
    updatedAt: fixtureTime(30),
    lastPolledAt: fixtureTime(30),
    lastError: {
      code: 'permission_denied',
      message: 'The tracker refused access: check the credentials linked in the project settings.',
      at: fixtureTime(30),
    },
  },
];

function item(n: number, patch: Partial<TaskSyncItem>): TaskSyncItem {
  return {
    id: fixtureId(111, n),
    ruleId: taskSyncRules[0]!.id,
    issue: {
      id: `${String(400 + n)}:${String(9_000 + n)}`,
      key: `#${String(400 + n)}`,
      title: `Issue ${String(n)}`,
      url: `${ISSUES}/${String(400 + n)}`,
    },
    status: 'started',
    sessionId: fixtureId(2, n),
    pullRequestUrl: null,
    readOnly: false,
    error: null,
    createdAt: fixtureTime(100 - n),
    updatedAt: FIXTURE_NOW,
    ...patch,
  };
}

/** Synced issues in every state the page draws, newest first. */
export const taskSyncItems: TaskSyncItem[] = [
  item(1, {
    issue: {
      id: '401:9001',
      key: '#401',
      title: 'Retry the payout webhook when the bank answers 503',
      url: `${ISSUES}/401`,
    },
  }),
  item(2, {
    status: 'pull_request',
    pullRequestUrl: 'https://github.com/northwind/payments-api/pull/88',
    issue: {
      id: '402:9002',
      key: '#402',
      title:
        'Idempotency keys collide when two refunds of the same charge arrive within one second and the ledger rounds the timestamp',
      url: `${ISSUES}/402`,
    },
  }),
  item(3, {
    status: 'closed',
    pullRequestUrl: 'https://github.com/northwind/payments-api/pull/85',
    issue: {
      id: '403:9003',
      key: '#403',
      title: 'Typo in the receipts email',
      url: `${ISSUES}/403`,
    },
  }),
  item(4, {
    status: 'started',
    readOnly: true,
    error: {
      code: 'write_back_denied',
      message:
        'The tracker refused to write (comment or status change). Grant write access to the token or the GitHub App; until then the issue is followed read-only.',
      at: fixtureTime(110),
    },
    issue: { id: '404:9004', key: '#404', title: 'Flaky payout test', url: `${ISSUES}/404` },
  }),
  item(5, {
    status: 'failed',
    sessionId: null,
    error: {
      code: 'session_not_created',
      message: 'The monthly budget of this project is spent.',
      at: fixtureTime(112),
    },
    issue: { id: '405:9005', key: '#405', title: 'Upgrade the Stripe SDK', url: `${ISSUES}/405` },
  }),
];

/** The Task Sync page of the fixture project. */
export const taskSyncOverview: TaskSyncOverview = {
  tracker: 'github',
  canManage: true,
  rules: taskSyncRules,
  items: taskSyncItems,
};

const admin = organizationAccount('admin');

/**
 * Mock options of an organization admin whose organization owns the fixture
 * project: the sidebar shows the Factory group (Jobs, Task Sync) and the page
 * lists the project.
 */
export const taskSyncMock = {
  organizationAccount: admin,
  sampleProject: { ...projectRecord(), organizationId: admin.currentOrganization?.id },
} satisfies Partial<MockApiOptions>;
