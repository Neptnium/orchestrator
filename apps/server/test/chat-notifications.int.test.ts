import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import {
  type ChatDestination,
  ChatNotificationSettingsSchema,
  type EventBody,
  type Project,
  type SessionDetail,
} from '@app/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DATABASE, type Db } from '../src/db/database.js';
import { ChatTransport, type ChatSendResult } from '../src/notifications/chat-transport.js';
import { NotificationsService } from '../src/notifications/notifications.service.js';
import type { RunningServer } from '../src/server.js';
import {
  ApiClient,
  createTestDatabase,
  FakeRunner,
  startTestServer,
  StubSandboxProvider,
  testConfig,
  waitFor,
  waitForSandboxStart,
} from './harness.js';
import { notificationObserver } from './notification-fixtures.js';

const ACCOUNT = '/api/notifications/chat';
const ORIGIN = 'https://app.example.test';
const CALLBACK = '/api/webhooks/slack/interactions';
const teams: ChatDestination = {
  kind: 'teams_webhook',
  webhookUrl:
    'https://example.logic.azure.com/workflows/example/triggers/manual/paths/invoke?sig=example',
};
const workspaceId = 'TTEST123';
const channelId = 'CTEST123';
const slackUserId = 'UTEST123';
const slackWebhook = (): ChatDestination => ({
  kind: 'slack_webhook',
  webhookUrl: `https://hooks.slack.com/services/TEST/TEST/${randomUUID()}`,
});

const cleanups: (() => Promise<void>)[] = [];
const deliveries: { destination: ChatDestination; payload: object }[] = [];
let sendResult: ChatSendResult;
let server: RunningServer;
let api: ApiClient;
let db: Db;
let provider: StubSandboxProvider;
let signingSecret: string;

beforeEach(async () => {
  const database = await createTestDatabase();
  cleanups.push(database.drop);
  const config = testConfig(database.url, {
    ORCH_ENVIRONMENT_KEY: randomBytes(32).toString('base64url'),
    ORCH_PUBLIC_ORIGIN: ORIGIN,
  });
  cleanups.push(() => rm(config.blob.dir, { recursive: true, force: true }));
  provider = new StubSandboxProvider();
  sendResult = 'accepted';
  signingSecret = randomBytes(32).toString('hex');
  vi.spyOn(ChatTransport.prototype, 'send').mockImplementation((destination, payload) => {
    deliveries.push({ destination, payload });
    return Promise.resolve(sendResult);
  });
  server = await startTestServer(config, provider);
  cleanups.push(() => server.close());
  db = server.app.get<Db>(DATABASE);
  api = new ApiClient(server.url);
  expect((await api.login()).status).toBe(200);
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  deliveries.length = 0;
  vi.restoreAllMocks();
});

function projectPath(project: Project): string {
  return `/api/projects/${project.id}/notifications/chat`;
}

function createProject(): Promise<Project> {
  return api.json('POST', '/api/projects', {
    name: 'Chat delivery',
    repoUrl: 'https://example.test/team/work.git',
    defaultBranch: 'main',
  });
}

function createSession(project?: Project): Promise<SessionDetail> {
  return api.json('POST', '/api/sessions', {
    name: 'Chat worker',
    ...(project === undefined ? {} : { projectId: project.id }),
  });
}

async function settings(path: string) {
  return ChatNotificationSettingsSchema.parse(await api.json('GET', path));
}

function raise(sessionId: string, dedupeKey: string) {
  return server.app.get(NotificationsService).raise({
    sessionId,
    dedupeKey,
    subject: { type: 'pr_opened', pullRequestNumber: 23, baseRef: 'main' },
  });
}

function signedClick(
  value: string,
  options: {
    user?: string;
    decision?: 'allow' | 'deny';
    time?: number;
    wrongSignature?: boolean;
  } = {},
) {
  const payload = {
    type: 'block_actions',
    team: { id: workspaceId },
    user: { id: options.user ?? slackUserId },
    channel: { id: channelId },
    actions: [{ type: 'button', action_id: `permission_${options.decision ?? 'allow'}`, value }],
  };
  const body = new URLSearchParams({ payload: JSON.stringify(payload) }).toString();
  const time = String(options.time ?? Math.floor(Date.now() / 1000));
  const signature = createHmac('sha256', options.wrongSignature ? randomUUID() : signingSecret)
    .update(`v0:${time}:${body}`)
    .digest('hex');
  return fetch(`${server.url}${CALLBACK}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      'x-slack-request-timestamp': time,
      'x-slack-signature': `v0=${signature}`,
    },
    body,
  });
}

const permission: EventBody = {
  type: 'permission.requested',
  payload: {
    turnId: 'chat-turn',
    requestId: 'chat-request',
    toolCallId: null,
    title: 'Apply the proposed change',
    description: 'Internal details',
    options: [
      { optionId: 'forever', label: 'Always allow', kind: 'allow_always' },
      { optionId: 'accept', label: 'Allow', kind: 'allow_once' },
      { optionId: 'decline', label: 'Deny', kind: 'reject_once' },
    ],
  },
};

describe('chat notifications', () => {
  it('stores opaque credentials and routes independently to project overrides or account defaults', async () => {
    const accountSlack = slackWebhook();
    const projectSlack = slackWebhook();
    const project = await createProject();
    const route = projectPath(project);
    const observer = await notificationObserver(api, db);
    expect((await api.request('PUT', `${ACCOUNT}/slack`, accountSlack)).status).toBe(204);
    expect((await api.request('PUT', `${ACCOUNT}/teams`, teams)).status).toBe(204);
    expect(await settings(route)).toEqual({
      available: true,
      interactionUrl: `${ORIGIN}${CALLBACK}`,
      slack: 'inherited',
      teams: 'inherited',
    });
    expect((await observer.request('GET', route)).status).toBe(403);
    expect((await observer.request('PUT', `${route}/slack`, projectSlack)).status).toBe(403);
    expect((await observer.request('POST', `${route}/slack/test`)).status).toBe(403);
    expect((await observer.request('DELETE', `${route}/slack`)).status).toBe(403);
    expect((await api.request('PUT', `${route}/slack`, projectSlack)).status).toBe(204);
    expect((await api.request('PUT', `${route}/teams`, { kind: 'disabled' })).status).toBe(204);
    const rows = await db.selectFrom('chat_notification_destinations').selectAll().execute();
    expect(rows.filter((row) => row.ciphertext !== null && row.key_id !== null)).toHaveLength(3);
    expect(JSON.stringify(rows)).not.toContain('webhookUrl');
    expect(JSON.stringify(await settings(ACCOUNT))).not.toContain('webhookUrl');

    const worker = await createSession(project);
    const solo = await createSession();
    await raise(worker.id, 'project');
    await raise(worker.id, 'project');
    await raise(solo.id, 'personal');
    await waitFor(() => (deliveries.length === 3 ? deliveries : undefined), 'three provider sends');
    expect(deliveries.map(({ destination }) => destination)).toEqual(
      expect.arrayContaining([accountSlack, projectSlack, teams]),
    );
    expect(
      deliveries.find(({ destination }) => destination.kind === 'teams_webhook')?.payload,
    ).toMatchObject({
      attachments: [
        {
          content: { actions: [{ type: 'Action.OpenUrl', url: `${ORIGIN}/sessions/${solo.id}` }] },
        },
      ],
    });

    expect((await api.request('DELETE', `${route}/slack`)).status).toBe(204);
    expect(await settings(route)).toMatchObject({ slack: 'inherited', teams: 'disabled' });
    expect((await api.request('POST', `${route}/slack/test`)).status).toBe(204);
    expect(deliveries.at(-1)?.destination).toEqual(accountSlack);
    expect(deliveries.at(-1)?.payload).toMatchObject({
      text: 'Test notification\nThis destination is connected.',
    });
    sendResult = 'rejected';
    expect((await api.request('POST', `${ACCOUNT}/teams/test`)).status).toBe(502);
  });

  it('verifies Slack bot approvals against the owner, active route and exact pending event', async () => {
    const slack: ChatDestination = {
      kind: 'slack_bot',
      botToken: `xoxb-${randomUUID()}`,
      channelId,
      approvals: { signingSecret, workspaceId, userId: slackUserId },
    };
    expect((await api.request('PUT', `${ACCOUNT}/slack`, slack)).status).toBe(204);
    expect((await api.request('PUT', `${ACCOUNT}/teams`, teams)).status).toBe(204);
    expect(await settings(ACCOUNT)).toMatchObject({
      slack: { kind: 'slack_bot', approvals: true },
    });
    const project = await createProject();
    const session = await createSession(project);
    await waitForSandboxStart(api, session.id);
    const sandboxId = session.sandboxId ?? '';
    const runner = new FakeRunner(server.url, sandboxId, provider.tokenOf(sandboxId));
    cleanups.push(() => runner.close());
    await runner.connect();
    const attach = await runner.nextCommand('session.attach');
    await runner.emit(session.id, attach.nextSeq, [
      { type: 'turn.started', payload: { turnId: 'chat-turn' } },
      permission,
    ]);
    const delivery = await waitFor(
      () => deliveries.find(({ destination }) => destination.kind === 'slack_bot'),
      'Slack permission buttons',
    );
    await waitFor(
      () => deliveries.find(({ destination }) => destination.kind === 'teams_webhook'),
      'Teams permission notification',
    );
    const payload = delivery.payload as {
      blocks: { type: string; elements?: { action_id: string; value: string }[] }[];
    };
    const actions = payload.blocks.find((block) => block.type === 'actions')?.elements ?? [];
    expect(actions.map((action) => action.action_id)).toEqual([
      'permission_allow',
      'permission_deny',
    ]);
    const value = actions[0]?.value;
    if (value === undefined) throw new Error('Missing Slack action value');
    expect(JSON.stringify(deliveries.map(({ payload }) => payload))).not.toContain(
      'Internal details',
    );
    expect((await signedClick(value, { wrongSignature: true })).status).toBe(401);
    expect((await signedClick(value, { time: Math.floor(Date.now() / 1000) - 301 })).status).toBe(
      401,
    );
    expect((await signedClick(value, { user: 'UOTHER' })).status).toBe(403);

    const account = await api.json<{ id: string }>('GET', '/api/auth/me');
    const membership = () =>
      db
        .updateTable('organization_members')
        .where('organization_id', '=', project.organizationId ?? '')
        .where('user_id', '=', account.id);
    await membership().set({ role: 'viewer' }).execute();
    try {
      expect((await signedClick(value)).status).toBe(403);
    } finally {
      await membership().set({ role: 'owner' }).execute();
    }

    const route = projectPath(project);
    expect((await api.request('PUT', `${route}/slack`, { kind: 'disabled' })).status).toBe(204);
    expect((await signedClick(value)).status).toBe(403);
    expect((await api.request('DELETE', `${route}/slack`)).status).toBe(204);
    const clicks = await Promise.all([
      signedClick(value),
      signedClick(value, { decision: 'deny' }),
    ]);
    expect(clicks.map((response) => response.status)).toEqual([200, 200]);
    const command = await runner.nextCommand('session.permission');
    expect(command.requestId).toBe('chat-request');
    expect(['accept', 'decline']).toContain(command.optionId);
    const audited = await db
      .selectFrom('audit_events')
      .select(['action', 'actor_user_id', 'organization_id', 'metadata'])
      .where('target_id', '=', session.id)
      .where('outcome', '=', 'success')
      .where('action', 'in', ['permission.approve', 'permission.deny'])
      .execute();
    expect(audited).toEqual([
      {
        action: command.decision === 'allow' ? 'permission.approve' : 'permission.deny',
        actor_user_id: account.id,
        organization_id: project.organizationId,
        metadata: {
          requestId: 'chat-request',
          optionId: command.optionId,
          submitted: command.decision,
          channel: 'slack',
          channelId,
        },
      },
    ]);

    expect(
      (
        await api.request('POST', `/api/sessions/${session.id}/permissions/chat-request`, {
          decision: 'deny',
        })
      ).status,
    ).toBe(409);
    expect(
      await db
        .selectFrom('runner_commands')
        .select('id')
        .where('kind', '=', 'session.permission')
        .execute(),
    ).toHaveLength(1);
    expect((await api.request('PUT', `${ACCOUNT}/slack`, slack)).status).toBe(204);
    expect((await signedClick(value)).status).toBe(401);
  });
});
