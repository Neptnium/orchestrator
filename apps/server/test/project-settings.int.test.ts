// Project settings (General and Agents tabs) and what new sessions inherit,
// through the HTTP API against a real Postgres.
import {
  AgentSettingsApiErrorSchema,
  DEFAULT_PROJECT_SETTINGS,
  MAX_SCRIPT_COMMAND_LENGTH,
  MAX_SCRIPT_STEP_NAME_LENGTH,
  MAX_SCRIPT_STEPS,
  type Project,
  ProjectSchema,
  type RoleAgent,
  type SessionDetail,
} from '@app/protocol';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { DefaultBranchResolver } from '../src/projects/default-branch.js';
import {
  attach,
  createProject,
  createSession,
  history,
  REPO,
  type SettingsTestServer,
  startSettingsServer,
  stopSettingsServer,
} from './settings-harness.js';

let test: SettingsTestServer;
let resolver: DefaultBranchResolver;
/** What the stubbed remote answers for its `HEAD`; null: unreachable. */
let remoteHead: string | null = null;
let lookups = 0;

beforeAll(async () => {
  // claude-code has no token here: the catalog reports it unavailable.
  test = await startSettingsServer();
  resolver = test.server.app.get(DefaultBranchResolver);
  resolver.lookup = () => {
    lookups++;
    return Promise.resolve(remoteHead);
  };
});

afterEach(async () => {
  for (const cleanup of test.cleanups.splice(0).reverse()) await cleanup();
  remoteHead = null;
  lookups = 0;
  await test.db.deleteFrom('driver_model_catalogs').execute();
});

afterAll(async () => {
  await stopSettingsServer(test);
});

const agent = (fields: Partial<RoleAgent> = {}): RoleAgent => ({
  driver: 'fake',
  model: null,
  effort: null,
  approvalMode: 'approve_for_me',
  ...fields,
});

function patch(project: Project, body: unknown, client = test.api): Promise<Response> {
  return client.request('PATCH', `/api/projects/${project.id}`, body);
}

async function patched(project: Project, body: unknown): Promise<Project> {
  const response = await patch(project, body);
  const text = await response.text();
  expect(response.status, text).toBe(200);
  return ProjectSchema.parse(JSON.parse(text));
}

describe('settings', () => {
  it('starts with the defaults, and a stored {} reads as the defaults', async () => {
    const project = await createProject(test.api);
    expect(ProjectSchema.parse(project).settings).toEqual(DEFAULT_PROJECT_SETTINGS);
    await test.db
      .updateTable('projects')
      .set({ settings: '{}' })
      .where('id', '=', project.id)
      .execute();
    const read = await test.api.json<Project>('GET', `/api/projects/${project.id}`);
    expect(read.settings).toEqual(DEFAULT_PROJECT_SETTINGS);
  });

  it('applies a patch and keeps the parts it does not name', async () => {
    const project = await createProject(test.api);
    const worker = agent({ model: 'm1', effort: 'high', approvalMode: 'auto' });
    let updated = await patched(project, { settings: { agents: { worker } } });
    expect(updated.settings.agents).toEqual({ ...DEFAULT_PROJECT_SETTINGS.agents, worker });

    updated = await patched(project, { settings: { workerAutomation: { autoReview: true } } });
    expect(updated.settings.agents.worker).toEqual(worker);
    expect(updated.settings.workerAutomation).toEqual({
      ...DEFAULT_PROJECT_SETTINGS.workerAutomation,
      autoReview: true,
    });

    updated = await patched(project, {
      settings: { scripts: { setup: [{ command: 'pnpm install' }] } },
    });
    expect(updated.settings.scripts).toEqual({
      setup: [{ name: null, command: 'pnpm install', timeLimitMinutes: 30, enabled: true }],
      cleanup: [],
    });
    updated = await patched(project, {
      settings: { scripts: { cleanup: [{ name: 'Down', command: 'make down' }] } },
    });
    // A phase replaces its whole list; the other phase stays.
    expect(updated.settings.scripts.setup).toHaveLength(1);
    expect(updated.settings.scripts.cleanup).toEqual([
      { name: 'Down', command: 'make down', timeLimitMinutes: 5, enabled: true },
    ]);
    expect(updated.settings.workerAutomation.autoReview).toBe(true);
    // Stored: a later read gives the same settings.
    const read = await test.api.json<Project>('GET', `/api/projects/${project.id}`);
    expect(read.settings).toEqual(updated.settings);
  });

  it('accepts both full script lists with JSON-escaped source text', async () => {
    const project = await createProject(test.api);
    const step = {
      name: '\u0001'.repeat(MAX_SCRIPT_STEP_NAME_LENGTH),
      command: '\u0001'.repeat(MAX_SCRIPT_COMMAND_LENGTH),
      enabled: false,
    };
    const steps = Array.from({ length: MAX_SCRIPT_STEPS }, () => step);
    const updated = await patched(project, {
      settings: { scripts: { setup: steps, cleanup: steps } },
    });
    expect(updated.settings.scripts.setup).toHaveLength(MAX_SCRIPT_STEPS);
    expect(updated.settings.scripts.cleanup).toHaveLength(MAX_SCRIPT_STEPS);
    expect(updated.settings.scripts.setup.at(-1)).toMatchObject(step);
    expect(updated.settings.scripts.cleanup.at(-1)).toMatchObject(step);
  });

  it('refuses an empty or invalid settings patch with 400, changing nothing', async () => {
    const project = await createProject(test.api);
    const step = { command: 'true' };
    const bodies: unknown[] = [
      { settings: {} },
      { settings: { agents: {} } },
      { settings: { scripts: {} } },
      { settings: { agents: { worker: { driver: 'fake' } } } },
      { settings: { agents: { worker: agent({ driver: 'nope' as RoleAgent['driver'] }) } } },
      { settings: { scripts: { setup: Array.from({ length: 21 }, () => step) } } },
      { settings: { scripts: { setup: [{ command: 'x', timeLimitMinutes: 121 }] } } },
      { settings: { scripts: { setup: [{ command: 'x', timeLimitMinutes: 0 }] } } },
      { settings: { scripts: { cleanup: [{ command: 'x', timeLimitMinutes: 16 }] } } },
      {
        settings: {
          scripts: {
            cleanup: [
              { command: 'a', timeLimitMinutes: 10 },
              { command: 'b', timeLimitMinutes: 6 },
            ],
          },
        },
      },
      {
        settings: {
          scripts: {
            setup: Array.from({ length: 3 }, () => ({ command: 'x', timeLimitMinutes: 90 })),
          },
        },
      },
      { settings: { scripts: { setup: [{ command: 'a\u0000b' }] } } },
      { settings: { scripts: { setup: [{ command: 'x'.repeat(4001) }] } } },
      { settings: { scripts: { setup: [{ command: '   ' }] } } },
      { settings: { scripts: { setup: [{ command: 'x', name: 'n'.repeat(101) }] } } },
      { settings: { workerAutomation: {} } },
    ];
    for (const body of bodies) {
      expect((await patch(project, body)).status, JSON.stringify(body).slice(0, 120)).toBe(400);
    }
    // Over the setup total only when enabled: disabled steps do not count.
    await patched(project, {
      settings: {
        scripts: {
          setup: [
            { command: 'a', timeLimitMinutes: 120 },
            { command: 'b', timeLimitMinutes: 120 },
            { command: 'c', timeLimitMinutes: 120, enabled: false },
          ],
        },
      },
    });
  });

  it('requires an admin to edit project settings', async () => {
    const project = await createProject(test.api);
    const response = await patch(
      project,
      { settings: { workerAutomation: { autoReview: true } } },
      test.other,
    );
    expect(response.status).toBe(403);
  });
});

describe('agents and the driver catalog', () => {
  it('refuses an unavailable driver with 422 naming every role, and stores nothing', async () => {
    const project = await createProject(test.api);
    const response = await patch(project, {
      settings: {
        agents: {
          worker: agent({ driver: 'claude-code' }),
          orchestrator: agent(),
          reviewer: agent({ driver: 'claude-code' }),
        },
        workerAutomation: { autoReview: true },
      },
    });
    expect(response.status).toBe(422);
    const body = AgentSettingsApiErrorSchema.parse(await response.json());
    expect(body.code).toBe('invalid_agent');
    expect(body.problems).toEqual([
      { role: 'worker', field: 'driver', code: 'driver_unavailable' },
      { role: 'reviewer', field: 'driver', code: 'driver_unavailable' },
    ]);
    const read = await test.api.json<Project>('GET', `/api/projects/${project.id}`);
    expect(read.settings).toEqual(DEFAULT_PROJECT_SETTINGS);
  });

  it('checks models and efforts only against a reported list', async () => {
    const project = await createProject(test.api);
    const other = await test.other.json<{ id: string }>('GET', '/api/auth/me');
    await test.db
      .insertInto('driver_model_catalogs')
      .values({
        user_id: other.id,
        driver: 'codex',
        models: JSON.stringify([
          { id: 'other-model', label: 'Other', isDefault: true, supportedEfforts: [] },
        ]),
      })
      .execute();
    // The owner's catalog is still static when only another user reported models.
    await patched(project, {
      settings: {
        agents: { worker: agent({ driver: 'codex', model: 'anything', effort: 'xhigh' }) },
      },
    });
    const owner = await test.api.json<{ id: string }>('GET', '/api/auth/me');
    await test.db
      .insertInto('driver_model_catalogs')
      .values({
        user_id: owner.id,
        driver: 'codex',
        models: JSON.stringify([
          { id: 'gpt-5', label: 'GPT-5', isDefault: true, supportedEfforts: ['low', 'medium'] },
          { id: 'gpt-mini', label: 'Mini', isDefault: false, supportedEfforts: [] },
        ]),
      })
      .execute();
    const refused = async (worker: RoleAgent) => {
      const response = await patch(project, { settings: { agents: { worker } } });
      expect(response.status).toBe(422);
      return AgentSettingsApiErrorSchema.parse(await response.json()).problems;
    };
    expect(await refused(agent({ driver: 'codex', model: 'nope', effort: 'low' }))).toEqual([
      { role: 'worker', field: 'model', code: 'unknown_model' },
    ]);
    expect(await refused(agent({ driver: 'codex', model: 'gpt-5', effort: 'xhigh' }))).toEqual([
      { role: 'worker', field: 'effort', code: 'unsupported_effort' },
    ]);
    // A null model is checked as the driver's default model.
    expect(await refused(agent({ driver: 'codex', model: null, effort: 'high' }))).toEqual([
      { role: 'worker', field: 'effort', code: 'unsupported_effort' },
    ]);
    const ok = await patched(project, {
      settings: {
        agents: { worker: agent({ driver: 'codex', model: 'gpt-5', effort: 'medium' }) },
      },
    });
    expect(ok.settings.agents.worker.model).toBe('gpt-5');
    // Roles the patch does not name are not checked again.
    await patched(project, { settings: { agents: { reviewer: agent() } } });
  });
});

describe('general: default branch and session prefix', () => {
  it('follows the remote when created without a branch, and keeps a given one', async () => {
    const auto = await createProject(test.api, { defaultBranch: undefined });
    expect(auto.defaultBranchAuto).toBe(true);
    expect(auto.defaultBranch).toBe('main');
    const fixed = await createProject(test.api, { defaultBranch: 'develop' });
    expect(fixed.defaultBranchAuto).toBe(false);
    expect(fixed.defaultBranch).toBe('develop');
  });

  it('fixes the branch, goes back to "auto" reading the remote, and refuses both at once', async () => {
    const project = await createProject(test.api, { defaultBranch: undefined });
    // Creation read the remote once (unreachable here: `main`).
    expect(lookups).toBe(1);
    lookups = 0;
    let updated = await patched(project, { defaultBranch: 'develop' });
    expect(updated).toMatchObject({ defaultBranch: 'develop', defaultBranchAuto: false });

    remoteHead = 'trunk';
    updated = await patched(project, { defaultBranchAuto: true });
    expect(updated).toMatchObject({ defaultBranch: 'trunk', defaultBranchAuto: true });
    expect(lookups).toBe(1);

    // An unreachable remote keeps the branch.
    remoteHead = null;
    await patched(project, { defaultBranch: 'develop' });
    updated = await patched(project, { defaultBranchAuto: true });
    expect(updated).toMatchObject({ defaultBranch: 'develop', defaultBranchAuto: true });

    updated = await patched(project, { defaultBranchAuto: false });
    expect(updated).toMatchObject({ defaultBranch: 'develop', defaultBranchAuto: false });
    // A branch and "false" together are fine.
    updated = await patched(project, { defaultBranch: 'main', defaultBranchAuto: false });
    expect(updated.defaultBranch).toBe('main');

    for (const body of [
      { defaultBranch: 'x', defaultBranchAuto: true },
      { defaultBranch: '-bad' },
      { defaultBranch: 'a..b' },
      { branchPrefix: 'Bad Prefix' },
      { branchPrefix: 'team/x' },
      { defaultBranchAuto: 'yes' },
    ]) {
      expect((await patch(project, body)).status, JSON.stringify(body)).toBe(400);
    }
    updated = await patched(project, { branchPrefix: 'team' });
    expect(updated.branchPrefix).toBe('team');
    const worker = await createSession(test.api, { projectId: project.id, name: 'Fix it' });
    expect(worker.branch).toBe('team/fix-it/root');
  });

  it('reads the remote again before creating a worker of a project that follows it', async () => {
    const project = await createProject(test.api, { defaultBranch: undefined });
    lookups = 0;
    remoteHead = 'release';
    await createSession(test.api, { projectId: project.id, role: 'orchestrator' });
    expect(lookups).toBe(0);
    await createSession(test.api, { projectId: project.id });
    expect(lookups).toBe(1);
    let read = await test.api.json<Project>('GET', `/api/projects/${project.id}`);
    expect(read.defaultBranch).toBe('release');

    // A project with a chosen branch never asks.
    await patched(project, { defaultBranch: 'main' });
    remoteHead = 'other';
    await createSession(test.api, { projectId: project.id });
    expect(lookups).toBe(1);
    read = await test.api.json<Project>('GET', `/api/projects/${project.id}`);
    expect(read.defaultBranch).toBe('main');
  });
});

describe('what a new session inherits (POST /api/sessions)', () => {
  const worker = agent({ model: 'm1', effort: 'high', approvalMode: 'auto' });
  const orchestrator = agent({ driver: 'codex', approvalMode: 'auto_approve' });

  async function project(): Promise<Project> {
    const created = await createProject(test.api);
    return patched(created, {
      settings: { agents: { worker, orchestrator }, workerAutomation: { autoReview: true } },
    });
  }

  it("starts a worker with the project's worker agent, in its row, event and attach", async () => {
    const { id } = await project();
    const session = await createSession(test.api, { projectId: id });
    expect(session).toMatchObject({
      driver: 'fake',
      model: 'm1',
      effort: 'high',
      approvalMode: 'auto',
      automation: { autoReview: true },
    });
    const created = (await history(test.api, session.id))[0];
    expect(created?.type).toBe('session.created');
    expect(created?.payload).toMatchObject({ model: 'm1', effort: 'high', approvalMode: 'auto' });
    const { command } = await attach(test, session, ['session.configure', 'approval_modes']);
    expect(command).toMatchObject({
      driver: 'fake',
      model: 'm1',
      effort: 'high',
      approvalMode: 'auto',
    });
  });

  it('lets the request choose, a model following its driver and an effort its model', async () => {
    const { id } = await project();
    const codex = await createSession(test.api, { projectId: id, driver: 'codex' });
    expect(codex).toMatchObject({
      driver: 'codex',
      model: null,
      effort: null,
      approvalMode: 'auto',
    });
    const noModel = await createSession(test.api, { projectId: id, model: null });
    expect(noModel).toMatchObject({ driver: 'fake', model: null, effort: null });
    const otherModel = await createSession(test.api, { projectId: id, model: 'm2' });
    expect(otherModel).toMatchObject({ model: 'm2', effort: null });
    const mode = await createSession(test.api, { projectId: id, approvalMode: 'approve_for_me' });
    expect(mode).toMatchObject({ model: 'm1', effort: 'high', approvalMode: 'approve_for_me' });
  });

  it("starts an orchestrator session with the project's orchestrator agent", async () => {
    const { id } = await project();
    const session = await createSession(test.api, { projectId: id, role: 'orchestrator' });
    expect(session).toMatchObject({
      driver: 'codex',
      model: null,
      effort: null,
      approvalMode: 'auto_approve',
    });
    expect(session.branch).toBeNull();
  });

  it('keeps what a running session started with when the project changes', async () => {
    const created = await project();
    const session = await createSession(test.api, { projectId: created.id });
    await patched(created, {
      settings: {
        agents: { worker: agent({ model: 'm9' }) },
        workerAutomation: { autoReview: false },
      },
    });
    const read = await test.api.json<SessionDetail>('GET', `/api/sessions/${session.id}`);
    expect(read).toMatchObject({
      model: 'm1',
      effort: 'high',
      approvalMode: 'auto',
      automation: { autoReview: true },
    });
    const later = await createSession(test.api, { projectId: created.id });
    expect(later).toMatchObject({ model: 'm9', automation: { autoReview: false } });
  });

  it('refuses with 409 when the inherited driver became unavailable', async () => {
    const created = await createProject(test.api);
    // Stored while claude-code was available; it is not on this server.
    await test.db
      .updateTable('projects')
      .set({ settings: JSON.stringify({ agents: { worker: agent({ driver: 'claude-code' }) } }) })
      .where('id', '=', created.id)
      .execute();
    const response = await test.api.request('POST', '/api/sessions', {
      name: 'x',
      projectId: created.id,
    });
    expect(response.status).toBe(409);
    // Choosing another driver still works.
    await createSession(test.api, { projectId: created.id, driver: 'fake' });
  });

  it('gives a session without project its agent, and the Auto mode of a new session', async () => {
    const session = await createSession(test.api, { repoUrl: REPO });
    expect(session).toMatchObject({
      driver: 'fake',
      model: null,
      effort: null,
      approvalMode: 'auto',
    });
    const created = (await history(test.api, session.id))[0];
    // The mode is written: the runner gives a session that recorded none the
    // legacy, most cautious mode.
    expect(created?.payload).toEqual({
      name: 'task',
      repoUrl: REPO,
      driver: 'fake',
      approvalMode: 'auto',
      sandboxId: session.sandboxId,
    });
    const { command } = await attach(test, session, ['session.configure', 'approval_modes']);
    expect(command).not.toHaveProperty('model');
    expect(command).not.toHaveProperty('effort');
    expect(command).toHaveProperty('approvalMode', 'auto');
    expect(command).not.toHaveProperty('scripts');

    const chosen = await createSession(test.api, { approvalMode: 'auto', model: 'm3' });
    const payload = (await history(test.api, chosen.id))[0]?.payload;
    expect(payload).toMatchObject({ model: 'm3', approvalMode: 'auto' });
    expect(payload).not.toHaveProperty('effort');
  });
});
