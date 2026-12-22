import { randomBytes } from 'node:crypto';
import {
  MAX_SANDBOX_BUILD_LOG_LENGTH,
  type Project,
  SANDBOX_SETTINGS_ROUTE,
  type SessionDetail,
} from '@app/protocol';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { JobsService } from '../src/jobs/jobs.service.js';
import { RepositoryBuildContext } from '../src/sandbox/repository-build-context.js';
import { SandboxImageError, type SandboxProvider } from '../src/sandbox/sandbox-provider.js';
import { StubSandboxProvider, waitFor, waitForSandboxStart } from './harness.js';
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

const REGISTRY = 'registry.example.test';
const IMAGE = { kind: 'image', reference: `${REGISTRY}/org/tools:current` } as const;
const DOCKERFILE = { kind: 'dockerfile', path: 'tools/Dockerfile' } as const;
const IMAGE_ID = `sha256:${'a'.repeat(64)}`;
const LOGIN = { username: 'test-user', password: 'registry-fixture' };

class ImageProvider extends StubSandboxProvider {
  pullImage = vi.fn<NonNullable<SandboxProvider['pullImage']>>();
  buildImage = vi.fn<NonNullable<SandboxProvider['buildImage']>>();
}

const provider = new ImageProvider();
let test: SettingsTestServer;
const context = Buffer.from('fake repository archive');
const readContext = vi.fn<RepositoryBuildContext['read']>().mockResolvedValue(context);

beforeAll(async () => {
  test = await startSettingsServer(
    {
      ORCH_ENVIRONMENT_KEY: randomBytes(32).toString('base64'),
      ORCH_SANDBOX_ALLOWED_REGISTRIES: REGISTRY,
      ORCH_SANDBOX_DOCKERFILE_BUILDS: 'true',
    },
    { provider },
  );
  test.server.app.get(RepositoryBuildContext).read = readContext;
});

beforeEach(() => {
  provider.pullImage.mockReset().mockResolvedValue(IMAGE_ID);
  provider.buildImage.mockReset().mockImplementation(({ onOutput }) => {
    const last = '\nInstalled project tools\n';
    onOutput(`😀${'x'.repeat(MAX_SANDBOX_BUILD_LOG_LENGTH - last.length - 1)}`);
    onOutput(last);
    return Promise.resolve({ image: IMAGE_ID, cached: false });
  });
});

afterAll(async () => {
  await stopSettingsServer(test);
});

function patchImage(project: Project, sandboxImage: unknown): Promise<Response> {
  return test.api.request('PATCH', `/api/projects/${project.id}`, { settings: { sandboxImage } });
}

function readSession(id: string): Promise<SessionDetail> {
  return test.api.json('GET', `/api/sessions/${id}`);
}

describe('project sandbox images', () => {
  it('encrypts registry logins and provisions only the matching project with the verified image', async () => {
    const project = await createProject(test.api);
    const path = `/api/projects/${project.id}/sandbox-registry/${REGISTRY}`;
    expect(await test.api.json('PUT', path, LOGIN)).toEqual({ configured: true });
    expect(await test.api.json('GET', path)).toEqual({ configured: true });
    expect((await test.other.request('GET', path)).status).toBe(403);
    expect((await test.other.request('PUT', path, LOGIN)).status).toBe(403);
    expect(
      await test.db
        .selectFrom('audit_events')
        .select(['outcome', 'metadata'])
        .where('action', '=', 'access.denied')
        .where('target_id', '=', project.id)
        .executeTakeFirstOrThrow(),
    ).toEqual({
      outcome: 'denied',
      metadata: {
        route: 'PUT /api/projects/:id/sandbox-registry/:registry',
        status: 403,
        code: 'role_required',
      },
    });

    const row = await test.db
      .selectFrom('project_sandbox_registry_credentials')
      .selectAll()
      .where('project_id', '=', project.id)
      .executeTakeFirstOrThrow();
    expect(row.value_encrypted.includes(Buffer.from(LOGIN.password))).toBe(false);
    expect(row.value_encrypted.includes(Buffer.from(LOGIN.username))).toBe(false);
    expect(row.key_id).toBe(test.config.environmentKeys.current?.id);

    expect((await patchImage(project, IMAGE)).status).toBe(200);
    expect(await test.api.json('GET', `/api/projects/${project.id}`)).toMatchObject({
      settings: { sandboxImage: IMAGE },
    });
    const session = await createSession(test.api, { projectId: project.id });
    await waitForSandboxStart(test.api, session.id);
    expect(provider.pullImage).toHaveBeenLastCalledWith(
      IMAGE.reference,
      test.config.sandbox.image,
      { ...LOGIN, registry: REGISTRY },
      expect.any(AbortSignal),
    );
    expect(provider.specs.get(session.sandboxId ?? '')).toMatchObject({
      image: IMAGE_ID,
      verifyRunner: true,
    });
    expect(JSON.stringify(provider.specs.get(session.sandboxId ?? ''))).not.toContain(
      LOGIN.password,
    );

    const otherProject = await createProject(test.api);
    expect((await patchImage(otherProject, IMAGE)).status).toBe(200);
    const anonymous = await createSession(test.api, { projectId: otherProject.id });
    await waitForSandboxStart(test.api, anonymous.id);
    expect(provider.pullImage).toHaveBeenLastCalledWith(
      IMAGE.reference,
      test.config.sandbox.image,
      null,
      expect.any(AbortSignal),
    );

    expect((await test.api.request('DELETE', path)).status).toBe(204);
    expect(await test.api.json('GET', path)).toEqual({ configured: false });
    const { id: actorId } = await test.api.json<{ id: string }>('GET', '/api/auth/me');
    const events = await test.db
      .selectFrom('audit_events')
      .select(['action', 'actor_user_id', 'organization_id', 'metadata'])
      .where('target_id', '=', project.id)
      .where('action', 'in', ['project.registry_login_set', 'project.registry_login_remove'])
      .orderBy('id')
      .execute();
    expect(events).toEqual(
      ['project.registry_login_set', 'project.registry_login_remove'].map((action) => ({
        action,
        actor_user_id: actorId,
        organization_id: project.organizationId,
        metadata: { registry: REGISTRY },
      })),
    );

    expect((await patchImage(project, null)).status).toBe(200);
    const defaultSession = await createSession(test.api, { projectId: project.id });
    await waitForSandboxStart(test.api, defaultSession.id);
    expect(provider.specs.get(defaultSession.sandboxId ?? '')?.image).toBe(
      test.config.sandbox.image,
    );
  });

  it('refuses registries outside the allowlist at settings save and again at start', async () => {
    const project = await createProject(test.api);
    const blocked = { kind: 'image', reference: 'blocked.example.test/org/tools:current' };
    expect((await patchImage(project, blocked)).status).toBe(400);
    // Simulates the administrator removing a registry after the setting was saved.
    await test.db
      .updateTable('projects')
      .set({ settings: JSON.stringify({ sandboxImage: blocked }) })
      .where('id', '=', project.id)
      .execute();
    const session = await createSession(test.api, { projectId: project.id });
    await waitFor(
      async () => ((await readSession(session.id)).status === 'failed' ? true : undefined),
      'registry refusal',
    );
    expect(provider.pullImage).not.toHaveBeenCalled();
    expect(provider.specs.has(session.sandboxId ?? '')).toBe(false);
    expect(await history(test.api, session.id)).toContainEqual(
      expect.objectContaining({
        type: 'session.failed',
        payload: {
          reason: 'provision_failed',
          message: "Sandbox registry blocked.example.test is not in the administrator's allowlist",
        },
      }),
    );
  });

  it('refuses at the last step an image whose registry was removed while it was pulled', async () => {
    const project = await createProject(test.api);
    expect((await patchImage(project, IMAGE)).status).toBe(200);
    // The administrator removes the registry on Settings › Sandboxes during the pull.
    provider.pullImage.mockImplementationOnce(async () => {
      await test.api.json('PUT', SANDBOX_SETTINGS_ROUTE, { 'sandboxes.imageRegistries': [] });
      return IMAGE_ID;
    });
    try {
      const session = await createSession(test.api, { projectId: project.id });
      await waitFor(
        async () => ((await readSession(session.id)).status === 'failed' ? true : undefined),
        'registry refusal after the pull',
      );
      expect(provider.pullImage).toHaveBeenCalledTimes(1);
      expect(provider.specs.has(session.sandboxId ?? '')).toBe(false);
      expect(await history(test.api, session.id)).toContainEqual(
        expect.objectContaining({
          type: 'session.failed',
          payload: {
            reason: 'provision_failed',
            message: `Sandbox registry ${REGISTRY} is not in the administrator's allowlist`,
          },
        }),
      );
    } finally {
      await test.api.json('PUT', SANDBOX_SETTINGS_ROUTE, {
        'sandboxes.imageRegistries': [REGISTRY],
      });
    }
  });

  it('records bounded build output and keeps the runner attach watermark', async () => {
    const project = await createProject(test.api, { defaultBranch: 'trunk' });
    expect((await patchImage(project, DOCKERFILE)).status).toBe(200);
    const session = await createSession(test.api, { projectId: project.id });
    const { command } = await attach(test, session);
    expect(command.nextSeq).toBe(2);
    expect(readContext).toHaveBeenLastCalledWith(
      REPO,
      project.organizationId,
      'trunk',
      DOCKERFILE.path,
      test.config.sandbox.image,
      expect.any(AbortSignal),
    );
    const log = (await readSession(session.id)).sandbox?.buildLog;
    expect(log).toMatchObject({ status: 'built', truncated: true });
    expect(log?.output).toHaveLength(MAX_SANDBOX_BUILD_LOG_LENGTH);
    expect(log?.output.startsWith('\uFFFD')).toBe(true);
    expect(log?.output.endsWith('Installed project tools\n')).toBe(true);
  });

  it('lets another sandbox start and the building sandbox stop during a slow build', async () => {
    const project = await createProject(test.api);
    expect((await patchImage(project, DOCKERFILE)).status).toBe(200);
    let finishBuild!: (result: { image: string; cached: boolean }) => void;
    const building = new Promise<{ image: string; cached: boolean }>((resolve) => {
      finishBuild = resolve;
    });
    provider.buildImage.mockReturnValueOnce(building);
    const session = await createSession(test.api, { projectId: project.id });
    const sandboxId = session.sandboxId ?? '';
    try {
      await waitFor(
        () => (provider.buildImage.mock.calls.length === 1 ? true : undefined),
        'the custom image build to start',
      );
      const standard = await createSession(test.api);
      await waitForSandboxStart(test.api, standard.id);
      expect((await test.api.request('POST', `/api/sessions/${session.id}/stop`, {})).ok).toBe(
        true,
      );
      await waitFor(
        async () => ((await readSession(session.id)).status === 'stopped' ? true : undefined),
        'the session to stop while its image build is held',
      );
    } finally {
      finishBuild({ image: IMAGE_ID, cached: false });
    }
    const jobs = test.server.app.get(JobsService);
    await waitFor(
      async () =>
        (await jobs.hasPending(test.db, 'sandbox.provision', sandboxId)) ? undefined : true,
      'the stopped sandbox provision job to settle',
    );
    expect(provider.specs.has(sandboxId)).toBe(false);
    expect((await readSession(session.id)).sandbox?.buildLog).toBeNull();
  });

  it('shows a failed build log without creating or starting a container', async () => {
    const project = await createProject(test.api);
    expect((await patchImage(project, DOCKERFILE)).status).toBe(200);
    provider.buildImage.mockImplementation(({ onOutput }) => {
      onOutput('Compiler failed\n');
      throw new SandboxImageError('Sandbox image build failed');
    });
    const session = await createSession(test.api, { projectId: project.id });
    await waitFor(
      async () => ((await readSession(session.id)).status === 'failed' ? true : undefined),
      'Dockerfile build failure',
    );
    expect((await readSession(session.id)).sandbox).toMatchObject({
      statusReason: 'Sandbox image build failed',
      buildLog: { status: 'failed', output: 'Compiler failed\n', truncated: false },
    });
    expect(provider.specs.has(session.sandboxId ?? '')).toBe(false);
    expect(provider.buildImage).toHaveBeenCalledTimes(1);
  });
});
