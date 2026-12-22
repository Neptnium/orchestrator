import { randomBytes, randomUUID } from 'node:crypto';
import {
  ApiErrorSchema,
  EventPayloadSchemas,
  RunnerEnvironmentErrorSchema,
  RunnerProjectEnvironmentResponseSchema,
  PolicyViolationSchema,
  type CreatedInvitation,
  type DriverInfo,
  type Me,
  type PolicySettings,
  type Project,
} from '@app/protocol';
import { sql } from 'kysely';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { ProjectSandboxImages } from '../src/sandbox/project-sandbox-images.service.js';
import { FakeGitHub, type FakeRepository } from './fake-github.js';
import { ApiClient, waitFor, waitForSandboxStart } from './harness.js';
import { grantTestRepository } from './repository-grant-fixtures.js';
import {
  createProject,
  createSession,
  history,
  startSettingsServer,
  stopSettingsServer,
  type SettingsTestServer,
} from './settings-harness.js';

const GITHUB = 'https://github.example';
const REGISTRY = 'registry.example.test';
const DEFAULTS_PATH = '/api/settings/policy-defaults';
let test: SettingsTestServer;
let fake: FakeGitHub;
let repository: FakeRepository;
let defaultOrganization!: string;

beforeAll(async () => {
  fake = await FakeGitHub.start({ webOrigin: GITHUB });
  fake.addInstallation({
    account: 'acme',
    permissions: {
      administration: 'read',
      metadata: 'read',
      contents: 'write',
      pull_requests: 'write',
      checks: 'read',
      statuses: 'read',
    },
  });
  repository = fake.addRepository({ owner: 'acme', name: 'widgets' });
  test = await startSettingsServer({
    ORCH_GIT_HOST: 'github',
    ORCH_GITHUB_APP_ID: fake.appId,
    ORCH_GITHUB_APP_PRIVATE_KEY: fake.privateKeyPem.trim().replaceAll('\n', '\\n'),
    ORCH_GITHUB_API_URL: fake.url,
    ORCH_GITHUB_HOST: 'github.example',
    ORCH_GITHUB_WEBHOOK_SECRET: 'fake-webhook-test',
    ORCH_ENVIRONMENT_KEY: randomBytes(32).toString('base64'),
    ORCH_SANDBOX_ALLOWED_REGISTRIES: REGISTRY,
    ORCH_SANDBOX_DOCKERFILE_BUILDS: 'true',
    OPENAI_API_KEY: 'test-only-openai-key',
  });
  const account = await test.api.json<Me>('GET', '/api/auth/me');
  defaultOrganization = account.currentOrganization?.id ?? '';
  await grantTestRepository(test.api);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await test.api.json('PUT', DEFAULTS_PATH, {});
  await test.api.json('PUT', policyPath(defaultOrganization), {});
});

afterAll(async () => {
  await stopSettingsServer(test);
  await fake.close();
});

function policyPath(id: string): string {
  return `/api/organizations/${id}/policies`;
}

function projectPath(project: Project): string {
  return `/api/projects/${project.id}`;
}

async function refused(request: Promise<Response>, policy: string) {
  const response = await request;
  expect(response.status).toBe(403);
  const body = (await response.json()) as { code: unknown; violations: unknown };
  expect(body.code).toBe('policy_violation');
  expect(
    PolicyViolationSchema.array()
      .parse(body.violations)
      .map((violation) => violation.policy),
  ).toContain(policy);
}

it('authorizes organization admins by membership and the former instance route by instance role, and audits both updates', async () => {
  const organizationId = defaultOrganization;
  const invitation = await test.api.json<CreatedInvitation>(
    'POST',
    `/api/organizations/${organizationId}/invitations`,
    { email: 'policy-admin@example.test', role: 'admin' },
  );
  const editor = new ApiClient(test.server.url);
  await editor.json('POST', '/api/invitations/register', {
    token: invitation.token,
    password: 'policy-fixture-password',
  });
  expect((await editor.login(invitation.email, 'policy-fixture-password')).status).toBe(200);
  expect((await editor.request('GET', policyPath(organizationId))).status).toBe(200);
  expect((await editor.request('PUT', DEFAULTS_PATH, {})).status).toBe(403);
  expect((await test.other.request('PUT', policyPath(organizationId), {})).status).toBe(403);

  await editor.json('PUT', policyPath(organizationId), { maxApprovalMode: 'auto' });
  // The former instance route is an alias for one release: an instance
  // administrator replaces the same policy, the only layer there is.
  await test.api.json('PUT', DEFAULTS_PATH, { maxApprovalMode: 'approve_for_me' });
  const saved = await editor.json<PolicySettings>('GET', policyPath(organizationId));
  expect(saved.policy).toEqual({ maxApprovalMode: 'approve_for_me' });
  expect(saved.instanceDefaults).toEqual({});
  const log = await test.db
    .selectFrom('audit_events')
    .select(['action', 'outcome', 'organization_id'])
    .where('action', 'in', ['organization.policy_update', 'instance.policy_defaults_update'])
    .where('outcome', '=', 'success')
    .execute();
  expect(log).toEqual(
    expect.arrayContaining([
      { action: 'organization.policy_update', outcome: 'success', organization_id: organizationId },
      { action: 'instance.policy_defaults_update', outcome: 'success', organization_id: null },
    ]),
  );
});

it('validates sandbox resource tiers against the installation ceiling and their order', async () => {
  const GIB = 1024 ** 3;
  const ceiling = { cpus: 2, memoryBytes: 2 * GIB };
  const path = policyPath(defaultOrganization);
  // The tiers of a policy that sets none: this server starts sandboxes at its ceiling.
  const bounds = {
    ceiling,
    inherited: { default: ceiling, autoApproveMax: ceiling, approvalMax: ceiling },
  };
  expect((await test.api.json<PolicySettings>('GET', path)).sandboxResourceBounds).toEqual(bounds);
  const invalid = async (target: string, sandboxResources: unknown, message: string) => {
    const response = await test.api.request('PUT', target, { sandboxResources });
    expect(response.status).toBe(400);
    expect(JSON.stringify(await response.json())).toContain(message);
  };
  await invalid(
    path,
    { approvalMax: { cpus: 2.5 } },
    'The approval maximum CPU (2.5 vCPU) is above the installation ceiling (2 vCPU).',
  );
  await invalid(
    path,
    { default: { memoryBytes: 3 * GIB } },
    'The default memory (3 GiB) is above the installation ceiling (2 GiB).',
  );
  await invalid(
    path,
    { default: { cpus: 1.5 }, autoApproveMax: { cpus: 1 } },
    'The automatic approval maximum CPU must be at least the default.',
  );
  // The former instance route checks the same bounds.
  await invalid(
    DEFAULTS_PATH,
    { approvalMax: { cpus: 2.5 } },
    'The approval maximum CPU (2.5 vCPU) is above the installation ceiling (2 vCPU).',
  );
  await invalid(
    DEFAULTS_PATH,
    { approvalMax: { cpus: 0.05 } },
    'The approval maximum CPU must be at least 0.1 vCPU so resized sandboxes can wake.',
  );
  await invalid(
    path,
    { approvalMax: { memoryBytes: 32 * 1024 ** 2 } },
    'The approval maximum memory must be at least 64 MiB so resized sandboxes can wake.',
  );
  const project = await createProject(test.api, { organizationId: defaultOrganization });
  const lowered = await test.api.request('PATCH', projectPath(project), {
    settings: { sandboxResources: { approvalMax: { cpus: 0.05 } } },
  });
  expect(lowered.status).toBe(400);
  expect(JSON.stringify(await lowered.json())).toContain('at least 0.1 vCPU');

  const tiers = {
    default: { cpus: 0.5, memoryBytes: GIB },
    autoApproveMax: { cpus: 1, memoryBytes: GIB },
    approvalMax: { cpus: 1.5 },
  };
  const saved = await test.api.json<PolicySettings>('PUT', path, { sandboxResources: tiers });
  expect(saved.policy.sandboxResources).toEqual(tiers);
  // The bounds are the installation's, whatever the policy holds.
  expect(saved.sandboxResourceBounds).toEqual(bounds);
  // A value above the one saved before is accepted up to the ceiling: it
  // used to be refused as above the instance value the organization inherited.
  const raised = await test.api.json<PolicySettings>('PUT', path, {
    sandboxResources: { autoApproveMax: { cpus: 1.25 }, approvalMax: { cpus: 2 } },
  });
  expect(raised.policy.sandboxResources).toEqual({
    autoApproveMax: { cpus: 1.25 },
    approvalMax: { cpus: 2 },
  });
});

it('keeps a migrated approval maximum below the wake floor readable and enforced', async () => {
  // Migration 0922 copies an old organization cap such as `cpus: 0.05` into `approvalMax`.
  const migrated = { sandboxResources: { approvalMax: { cpus: 0.05 } } };
  await test.db
    .updateTable('organizations')
    .set({ policy: JSON.stringify(migrated) })
    .where('id', '=', defaultOrganization)
    .execute();
  const settings = await test.api.json<PolicySettings>('GET', policyPath(defaultOrganization));
  expect(settings.policy).toEqual(migrated);
  const project = await createProject(test.api, { organizationId: defaultOrganization });
  const session = await createSession(test.api, { projectId: project.id });
  await waitForSandboxStart(test.api, session.id);
  expect(test.provider.specs.get(session.sandboxId ?? '')?.resources.cpus).toBe(0.05);

  // Unrelated edits keep the stored cap; a new value below the floor is refused.
  const saved = await test.api.json<PolicySettings>('PUT', policyPath(defaultOrganization), {
    ...migrated,
    requireHardenedSandbox: true,
  });
  expect(saved.policy).toEqual({ ...migrated, requireHardenedSandbox: true });
  const lowered = await test.api.request('PUT', policyPath(defaultOrganization), {
    sandboxResources: { approvalMax: { cpus: 0.06 } },
  });
  expect(lowered.status).toBe(400);
  expect(JSON.stringify(await lowered.json())).toContain('at least 0.1 vCPU');
});

it('applies an organization hardened requirement to newly provisioned sessions', async () => {
  const project = await createProject(test.api, { organizationId: defaultOrganization });
  const create = vi.spyOn(test.provider, 'create');
  await test.api.json('PUT', policyPath(defaultOrganization), { requireHardenedSandbox: true });
  const session = await createSession(test.api, { projectId: project.id });
  await waitForSandboxStart(test.api, session.id);
  expect(create).toHaveBeenCalledWith(
    expect.objectContaining({ sandboxId: session.sandboxId, profile: 'hardened' }),
    expect.any(AbortSignal),
  );
});

it('lets governance writes finish during provisioning while policy writes wait', async () => {
  const project = await createProject(test.api, { organizationId: defaultOrganization });
  let releaseCreate!: () => void;
  const paused = new Promise<void>((resolve) => {
    releaseCreate = resolve;
  });
  let provisioning = false;
  const create = test.provider.create.bind(test.provider);
  vi.spyOn(test.provider, 'create').mockImplementation(async (spec) => {
    provisioning = true;
    await paused;
    return create(spec);
  });

  let governance: Promise<Response> | undefined;
  let policyWrites: Promise<Response>[] = [];
  try {
    await createSession(test.api, { projectId: project.id });
    await waitFor(() => provisioning || undefined, 'sandbox provider to reach create');
    let status: number | undefined;
    governance = test.api
      .request('POST', '/api/projects', {
        name: randomUUID(),
        organizationId: defaultOrganization,
        repoUrl: project.repoUrl,
        defaultBranch: 'main',
      })
      .then((response) => {
        status = response.status;
        return response;
      });
    const governanceOutcome = await waitFor(async () => {
      if (status !== undefined) return status;
      const { rows } = await sql<{ waiting: boolean }>`
        select exists (
          select 1 from pg_stat_activity
          where datname = current_database() and wait_event_type = 'Lock'
            and query like 'select % from "organizations" %for no key update%'
        ) as waiting
      `.execute(test.db);
      return rows[0]?.waiting === true ? 'blocked on the organization row' : undefined;
    }, 'project creation to finish or wait on the organization row');
    expect(governanceOutcome).toBe(201);

    policyWrites = [
      test.api.request('PUT', policyPath(defaultOrganization.toUpperCase()), {
        maxApprovalMode: 'auto',
      }),
      test.api.request('PUT', DEFAULTS_PATH, { maxApprovalMode: 'approve_for_me' }),
    ];
    await waitFor(async () => {
      const { rows } = await sql<{ waiting: number }>`
        select count(*)::int as waiting from pg_stat_activity
        where datname = current_database() and wait_event_type = 'Lock'
          and query like 'select pg_advisory_xact_lock(%'
      `.execute(test.db);
      return rows[0]?.waiting === 2 ? true : undefined;
    }, 'both policy writes to wait for provisioning');
  } finally {
    releaseCreate();
    await Promise.all([governance, ...policyWrites]);
  }
  expect((await Promise.all(policyWrites)).map((response) => response.status)).toEqual([200, 200]);
});

it('reports legacy settings, lets admins repair them by section and refuses starts until repaired', async () => {
  const project = await createProject(test.api, { organizationId: defaultOrganization });
  const other = await createProject(test.api);
  await test.api.json('PATCH', projectPath(project), {
    settings: {
      egress: { allowedHosts: ['*.example.test'] },
      sandboxResources: { default: { cpus: 2 }, pidsLimit: 100 },
    },
  });
  const blocked = await test.api.json<PolicySettings>('PUT', policyPath(defaultOrganization), {
    allowedExtraHosts: ['packages.example.test'],
    sandboxResources: { default: { cpus: 0.75, memoryBytes: 128 * 1024 ** 2 }, pidsLimit: 80 },
  });
  expect(blocked.affectedProjects).toMatchObject([
    {
      id: project.id,
      violations: [{ policy: 'allowedExtraHosts' }, { policy: 'sandboxResources' }],
    },
  ]);
  await refused(
    test.api.request('POST', '/api/sessions', { name: 'blocked', projectId: project.id }),
    'allowedExtraHosts',
  );
  await refused(
    test.api.request('PATCH', projectPath(project), {
      settings: { egress: { allowedHosts: ['packages.example.test:8443'] } },
    }),
    'allowedExtraHosts',
  );
  await test.api.json('PATCH', projectPath(project), {
    settings: { egress: { allowedHosts: ['PACKAGES.example.test:443'] } },
  });
  await refused(
    test.api.request('POST', '/api/sessions', { name: 'blocked', projectId: project.id }),
    'sandboxResources',
  );
  await test.api.json('PATCH', projectPath(project), {
    settings: { sandboxResources: { default: { cpus: 0.5 } } },
  });
  const session = await createSession(test.api, { projectId: project.id });
  const unrelated = await createSession(test.api, { projectId: other.id });
  await waitForSandboxStart(test.api, session.id);
  await waitForSandboxStart(test.api, unrelated.id);
  expect(test.provider.specs.get(session.sandboxId ?? '')?.resources).toEqual({
    cpus: 0.5,
    memoryBytes: 128 * 1024 ** 2,
    pidsLimit: 80,
  });
  expect(test.provider.specs.get(unrelated.sandboxId ?? '')?.resources.cpus).toBe(0.75);

  await test.api.json('PUT', policyPath(defaultOrganization), { requireRestrictedEgress: true });
  await refused(
    test.api.request('POST', '/api/sessions', { name: 'blocked', projectId: project.id }),
    'requireRestrictedEgress',
  );
  expect(test.provider.specs.has(session.sandboxId ?? '')).toBe(true);
});

it('filters the catalog and checks explicit agent, model and approval choices on starts and configuration', async () => {
  const project = await createProject(test.api);
  const existing = await createSession(test.api, { projectId: project.id });
  await waitForSandboxStart(test.api, existing.id);
  // A scripted runner would advertise these via hello. There is no external agent.
  await test.db
    .updateTable('sandboxes')
    .set({
      runner_capabilities: ['session.configure', 'approval_modes'],
    })
    .where('id', '=', existing.sandboxId ?? '')
    .execute();
  await test.db
    .updateTable('sessions')
    .set({ status: 'ready' })
    .where('id', '=', existing.id)
    .execute();
  await test.api.json('PUT', policyPath(defaultOrganization), {
    allowedAgents: ['fake'],
    allowedModels: { fake: ['allowed'] },
    maxApprovalMode: 'approve_for_me',
  });
  const catalog = await test.api.json<DriverInfo[]>('GET', `${projectPath(project)}/drivers`);
  expect(catalog.find(({ id }) => id === 'fake')).toMatchObject({
    explicitModelRequired: true,
    models: [{ id: 'allowed', isDefault: false }],
  });
  expect(catalog.find(({ id }) => id === 'codex')).toMatchObject({ available: false, models: [] });
  await refused(
    test.api.request('POST', `/api/sessions/${existing.id}/config`, { model: 'blocked' }),
    'allowedModels',
  );
  await refused(
    test.api.request('POST', `/api/sessions/${existing.id}/config`, {
      approvalMode: 'auto_approve',
    }),
    'maxApprovalMode',
  );

  const agent = { driver: 'fake', model: 'allowed', effort: null, approvalMode: 'approve_for_me' };
  await test.api.json('PATCH', projectPath(project), {
    settings: { agents: { worker: agent, orchestrator: agent, reviewer: agent } },
  });
  await refused(
    test.api.request('POST', '/api/sessions', {
      name: 'blocked',
      projectId: project.id,
      model: null,
    }),
    'allowedModels',
  );
  await refused(
    test.api.request('POST', '/api/sessions', {
      name: 'blocked',
      projectId: project.id,
      driver: 'codex',
    }),
    'allowedAgents',
  );
  await refused(
    test.api.request('POST', '/api/sessions', {
      name: 'blocked',
      projectId: project.id,
      approvalMode: 'auto_approve',
    }),
    'maxApprovalMode',
  );
  await createSession(test.api, { projectId: project.id });
});

it('intersects the project model allowlist with the available W8 gateway providers', async () => {
  const project = await createProject(test.api);
  const agent = {
    driver: 'opencode',
    model: 'openai/gpt-5.2',
    effort: null,
    approvalMode: 'approve_for_me',
  };
  await test.api.json('PATCH', projectPath(project), {
    settings: { agents: { worker: agent, orchestrator: agent, reviewer: agent } },
  });
  await test.api.json('PUT', policyPath(defaultOrganization), {
    allowedAgents: ['opencode'],
    allowedModels: { opencode: ['openai/gpt-5.2', 'anthropic/claude-sonnet-4-6'] },
  });
  const catalog = await test.api.json<DriverInfo[]>('GET', `${projectPath(project)}/drivers`);
  expect(catalog.find(({ id }) => id === 'opencode')).toMatchObject({
    available: true,
    explicitModelRequired: true,
    models: [{ id: 'openai/gpt-5.2', isDefault: false }],
  });
  await refused(
    test.api.request('POST', '/api/sessions', {
      name: 'blocked',
      projectId: project.id,
      driver: 'opencode',
      model: 'openai/not-allowed',
    }),
    'allowedModels',
  );
  expect(
    await createSession(test.api, {
      projectId: project.id,
      driver: 'opencode',
      model: 'openai/gpt-5.2',
    }),
  ).toMatchObject({ driver: 'opencode', model: 'openai/gpt-5.2' });
});

it('refuses registry and Dockerfile settings and rechecks the captured image before creating the sandbox', async () => {
  const project = await createProject(test.api);
  const image = { kind: 'image', reference: `${REGISTRY}/acme/tools:current` };
  await test.api.json('PATCH', projectPath(project), { settings: { sandboxImage: image } });
  let markStarted!: () => void;
  let finish!: (image: string) => void;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  const imageReady = new Promise<string>((resolve) => {
    finish = resolve;
  });
  const images = test.server.app.get(ProjectSandboxImages);
  const originalPrepare = images.prepare.bind(images);
  vi.spyOn(images, 'prepare').mockImplementation((...args) => {
    const source = args[0].image_source;
    if (source?.kind !== 'image' || source.reference !== image.reference) {
      return originalPrepare(...args);
    }
    markStarted();
    return imageReady;
  });
  const session = await createSession(test.api, { projectId: project.id });
  try {
    await started;
    await test.api.json('PUT', policyPath(defaultOrganization), {
      allowedImageRegistries: [],
      allowDockerfileBuilds: false,
    });
    const fresh = await createProject(test.api);
    await refused(
      test.api.request('PATCH', projectPath(fresh), {
        settings: { sandboxImage: image },
      }),
      'allowedImageRegistries',
    );
    await refused(
      test.api.request('PATCH', projectPath(project), {
        settings: { sandboxImage: { kind: 'dockerfile', path: 'Dockerfile' } },
      }),
      'allowDockerfileBuilds',
    );
    await test.api.json('PATCH', projectPath(project), { settings: { sandboxImage: null } });
  } finally {
    finish('sha256:unused');
  }
  const failed = await waitFor(async () => {
    const events = await history(test.api, session.id);
    return events.find(({ type }) => type === 'session.failed');
  }, 'provisioning refusal');
  expect(EventPayloadSchemas['session.failed'].parse(failed.payload).message).toContain(
    'organization policy allowlist',
  );
  expect(test.provider.specs.has(session.sandboxId ?? '')).toBe(false);
});

it('requires verifiable host review protection on the base of worker pull requests', async () => {
  const project = await createProject(test.api, { repoUrl: `${GITHUB}/acme/widgets` });
  const worker = await createSession(test.api, { projectId: project.id });
  const sha = '1'.repeat(40);
  repository.branches.set(worker.branch ?? '', sha);
  await test.api.json('PUT', policyPath(defaultOrganization), { requirePullRequestReview: true });
  const path = `/api/sessions/${worker.id}/pull-request`;
  const denied = await test.api.request('POST', path, { title: 'Review policy check' });
  const refusal: unknown = await denied.json();
  expect(denied.status, JSON.stringify(refusal)).toBe(403);
  expect(ApiErrorSchema.parse(refusal).message).toContain('requires pull request review');
  expect(repository.pulls).toHaveLength(0);
  await waitForSandboxStart(test.api, worker.id);
  const credentialPath = `/api/runner/sessions/${worker.id}/git-credential`;
  const sandboxToken = test.provider.tokenOf(worker.sandboxId ?? '');
  const push = () =>
    test.api.request(
      'POST',
      credentialPath,
      {
        requestId: randomUUID(),
        repoUrl: project.repoUrl,
        operation: 'push',
        fresh: false,
      },
      { authorization: `Bearer ${sandboxToken}` },
    );
  const deniedPush = await push();
  expect(deniedPush.status).toBe(403);
  expect(ApiErrorSchema.parse(await deniedPush.json()).message).toContain(
    'requires pull request review',
  );

  const reviews = {
    dismiss_stale_reviews: true,
    required_approving_review_count: 1,
    bypass_pull_request_allowances: { users: [], teams: [], apps: [{ slug: 'bypass-app' }] },
  };
  repository.branchProtection = new Map([
    [
      'main',
      {
        enforce_admins: { enabled: true },
        required_pull_request_reviews: reviews,
      },
    ],
  ]);
  expect((await test.api.request('POST', path, { title: 'Review policy check' })).status).toBe(403);
  reviews.bypass_pull_request_allowances.apps = [];
  expect((await test.api.request('POST', path, { title: 'Review policy check' })).status).toBe(201);
  expect(repository.pulls).toHaveLength(1);
  expect((await push()).status).toBe(200);
});

it('pins complete MCP declarations and refuses delivery if policy changes after sandbox startup', async () => {
  const declaration = {
    name: 'docs',
    type: 'http',
    url: 'https://tools.example.test/mcp',
    headers: [],
  };
  const path = policyPath(defaultOrganization);
  await test.api.json('PUT', path, { allowedMcpServers: [declaration] });
  const project = await createProject(test.api);
  await refused(
    test.api.request('PATCH', projectPath(project), {
      settings: { mcpServers: [{ ...declaration, url: 'https://other.example.test/mcp' }] },
    }),
    'allowedMcpServers',
  );
  await test.api.json('PATCH', projectPath(project), { settings: { mcpServers: [declaration] } });
  const session = await createSession(test.api, { projectId: project.id });
  await waitForSandboxStart(test.api, session.id);
  const token = test.provider.tokenOf(session.sandboxId ?? '');
  const environment = () =>
    test.api.request(
      'POST',
      `/api/runner/sessions/${session.id}/environment`,
      { requestId: randomUUID(), includeMcp: true },
      { authorization: `Bearer ${token}` },
    );
  expect(
    RunnerProjectEnvironmentResponseSchema.parse(await (await environment()).json()).mcpServers,
  ).toEqual([declaration]);

  const updated = await test.api.json<PolicySettings>('PUT', path, { allowedMcpServers: [] });
  expect(updated.affectedProjects).toMatchObject([
    { id: project.id, violations: [{ policy: 'allowedMcpServers' }] },
  ]);
  const denied = await environment();
  expect(denied.status).toBe(403);
  const error = RunnerEnvironmentErrorSchema.parse(await denied.json());
  expect(error.code).toBe('policy_violation');
  expect(error.message).toContain('organization policy allowlist');
  await refused(
    test.api.request('POST', '/api/sessions', {
      name: 'blocked-mcp',
      projectId: project.id,
    }),
    'allowedMcpServers',
  );
  await refused(
    test.api.request('PATCH', projectPath(project), {
      settings: { mcpServers: [{ ...declaration, url: 'https://other.example.test/mcp' }] },
    }),
    'allowedMcpServers',
  );
  await test.api.json('PATCH', projectPath(project), { settings: { mcpServers: [] } });
  await createSession(test.api, { projectId: project.id });
});
