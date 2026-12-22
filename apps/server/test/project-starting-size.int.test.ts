import { type Me, type Project } from '@app/protocol';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { waitForSandboxStart } from './harness.js';
import {
  createProject,
  createSession,
  startSettingsServer,
  stopSettingsServer,
  type SettingsTestServer,
} from './settings-harness.js';

const GIB = 1024 ** 3;

let test: SettingsTestServer;
let policyPath: string;

beforeAll(async () => {
  // The installation starts sandboxes at 2 vCPU and 2 GiB, up to 8 vCPU and 16 GiB.
  test = await startSettingsServer({
    ORCH_SANDBOX_RESOURCE_MAX: JSON.stringify({ cpus: 8, memoryBytes: 16 * GIB }),
  });
  const me = await test.api.json<Me>('GET', '/api/auth/me');
  policyPath = `/api/organizations/${me.currentOrganization!.id}/policies`;
  // The workspace's automatic approval maximum: 4 vCPU and 4 GiB.
  await test.api.json('PUT', policyPath, {
    sandboxResources: { autoApproveMax: { cpus: 4, memoryBytes: 4 * GIB } },
  });
});

afterAll(async () => {
  await stopSettingsServer(test);
});

/**
 * Starts a session of the project and gives the CPU and memory its sandbox got.
 *
 * @param project - The project.
 * @returns The sandbox's CPU and memory.
 */
async function startedWith(project: Project): Promise<{ cpus: number; memoryBytes: number }> {
  const session = await createSession(test.api, { projectId: project.id });
  await waitForSandboxStart(test.api, session.id);
  const resources = test.provider.specs.get(session.sandboxId ?? '')?.resources;
  return { cpus: resources?.cpus ?? NaN, memoryBytes: resources?.memoryBytes ?? NaN };
}

/**
 * Saves a project's settings.
 *
 * @param project - The project.
 * @param settings - What to change.
 * @returns The response.
 */
function patch(project: Project, settings: object): Promise<Response> {
  return test.api.request('PATCH', `/api/projects/${project.id}`, { settings });
}

it('starts sandboxes with a starting size lower or higher than the workspace one', async () => {
  const project = await createProject(test.api);
  expect(await startedWith(project)).toEqual({ cpus: 2, memoryBytes: 2 * GIB });

  expect((await patch(project, { sandboxResources: { default: { cpus: 1 } } })).status).toBe(200);
  expect(await startedWith(project)).toEqual({ cpus: 1, memoryBytes: 2 * GIB });

  // Higher than the workspace's 2 vCPU, up to its automatic maximum.
  const higher = { default: { cpus: 4, memoryBytes: 3 * GIB } };
  const saved = await patch(project, { sandboxResources: higher });
  expect(saved.status).toBe(200);
  expect(((await saved.json()) as Project).settings.sandboxResources).toEqual(higher);
  expect(await startedWith(project)).toEqual({ cpus: 4, memoryBytes: 3 * GIB });
});

it("refuses a starting size above the workspace's automatic maximum, naming it", async () => {
  const project = await createProject(test.api);
  const refused = await patch(project, { sandboxResources: { default: { cpus: 5 } } });
  expect(refused.status).toBe(400);
  expect(await refused.text()).toContain(
    "A project's sandboxes can start with 4 vCPU of CPU at most (requested 5 vCPU): the automatic approval maximum, set in Settings › Sandboxes › Size.",
  );
  const memory = await patch(project, { sandboxResources: { default: { memoryBytes: 8 * GIB } } });
  expect(memory.status).toBe(400);
  expect(await memory.text()).toContain('4 GiB of memory at most');
  const stored = await test.api.json<Project>('GET', `/api/projects/${project.id}`);
  expect(stored.settings.sandboxResources).toBeUndefined();
});

it('clamps a stored starting size when the workspace lowers its maximum, and still starts', async () => {
  const project = await createProject(test.api);
  const size = { default: { cpus: 4, memoryBytes: 4 * GIB } };
  expect((await patch(project, { sandboxResources: size })).status).toBe(200);
  try {
    await test.api.json('PUT', policyPath, {
      sandboxResources: { autoApproveMax: { cpus: 3, memoryBytes: 3 * GIB } },
    });
    expect(await startedWith(project)).toEqual({ cpus: 3, memoryBytes: 3 * GIB });
    // Saving another field, or the same size, keeps the stored value.
    expect((await patch(project, { sandboxIdleStopMinutes: 30 })).status).toBe(200);
    expect((await patch(project, { sandboxResources: size })).status).toBe(200);
    const stored = await test.api.json<Project>('GET', `/api/projects/${project.id}`);
    expect(stored.settings.sandboxResources).toEqual(size);
  } finally {
    await test.api.json('PUT', policyPath, {
      sandboxResources: { autoApproveMax: { cpus: 4, memoryBytes: 4 * GIB } },
    });
  }
});

it('refuses the removed per-project caps, and ignores them when a previous version stores them', async () => {
  const project = await createProject(test.api);
  for (const removed of [
    { autoApproveMax: { cpus: 3 } },
    { approvalMax: { cpus: 3 } },
    { diskBytes: 5 * GIB },
    { pidsLimit: 64 },
  ]) {
    expect((await patch(project, { sandboxResources: removed })).status).toBe(400);
  }
  const unrelated = await createProject(test.api);
  const session = await createSession(test.api, { projectId: unrelated.id });
  await waitForSandboxStart(test.api, session.id);
  const workspace = test.provider.specs.get(session.sandboxId ?? '')?.resources;

  // A server of the previous version, during a rolling upgrade, writes them.
  await test.db
    .updateTable('projects')
    .set({
      settings: JSON.stringify({
        sandboxResources: {
          default: { cpus: 1 },
          autoApproveMax: { cpus: 1 },
          approvalMax: { cpus: 1 },
          pidsLimit: 64,
        },
      }),
    })
    .where('id', '=', project.id)
    .execute();
  const read = await test.api.json<Project>('GET', `/api/projects/${project.id}`);
  expect(read.settings.sandboxResources).toEqual({ default: { cpus: 1 } });
  const started = await createSession(test.api, { projectId: project.id });
  await waitForSandboxStart(test.api, started.id);
  expect(test.provider.specs.get(started.sandboxId ?? '')?.resources).toEqual({
    ...workspace,
    cpus: 1,
  });
  // The next save leaves them out.
  expect((await patch(project, { sandboxIdleStopMinutes: 15 })).status).toBe(200);
  const row = await test.db
    .selectFrom('projects')
    .select('settings')
    .where('id', '=', project.id)
    .executeTakeFirstOrThrow();
  expect((row.settings as { sandboxResources?: unknown }).sandboxResources).toEqual({
    default: { cpus: 1 },
  });
});
