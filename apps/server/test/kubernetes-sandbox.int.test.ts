import { randomBytes, randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { request } from 'node:https';
import {
  RUNNER_CA_CERT_ENV,
  RunnerProjectEnvironmentResponseSchema,
  runnerEnvironmentPath,
  type EventsPage,
  type ProjectMcpServer,
  type SessionDetail,
} from '@app/protocol';
import type { V1NetworkPolicy, V1Pod } from '@kubernetes/client-node';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { DATABASE, type Db } from '../src/db/database.js';
import { KubernetesSandboxProvider } from '../src/sandbox/kubernetes-sandbox-provider.js';
import type { RunningServer } from '../src/server.js';
import { startFakeKubernetes } from './fake-kubernetes.js';
import {
  ApiClient,
  createTestDatabase,
  FakeRunner,
  startTestServer,
  testConfig,
  waitFor,
  waitForSandboxStart,
} from './harness.js';
import { createProject } from './settings-harness.js';

const namespace = 'integration-sandboxes';

describe('Kubernetes sandbox lifecycle with Postgres', () => {
  let kubernetes: Awaited<ReturnType<typeof startFakeKubernetes>>;
  let database: Awaited<ReturnType<typeof createTestDatabase>>;
  let config: ReturnType<typeof testConfig>;
  let server: RunningServer;
  let api: ApiClient;
  const runners: FakeRunner[] = [];
  const cleanups: (() => Promise<void>)[] = [];

  beforeAll(async () => {
    database = await createTestDatabase();
    cleanups.push(() => database.drop());
    kubernetes = await startFakeKubernetes();
    cleanups.push(kubernetes.close);
    config = testConfig(database.url, {
      ORCH_SANDBOX_PROVIDER: 'kubernetes',
      ORCH_KUBERNETES_NAMESPACE: namespace,
      ORCH_KUBERNETES_KUBECONFIG: kubernetes.kubeconfigPath,
      ORCH_ENVIRONMENT_KEY: randomBytes(32).toString('base64'),
      ORCH_RUNNER_TLS_MODE: 'required',
      ORCH_RUNNER_TLS_PORT: '0',
      ORCH_KUBERNETES_SERVER_PORT: '3443',
      ORCH_RUNNER_SERVER_URL: 'wss://127.0.0.1:3443',
    });
    cleanups.push(() => rm(config.blob.dir, { recursive: true, force: true }));
    server = await startTestServer(
      config,
      new KubernetesSandboxProvider(config.sandbox.kubernetes),
    );
    cleanups.push(() => server.close());
    api = new ApiClient(server.url);
    expect((await api.login()).status).toBe(200);
  });

  afterEach(async () => {
    for (const runner of runners.splice(0)) await runner.close();
  });

  afterAll(async () => {
    for (const cleanup of cleanups.reverse()) await cleanup();
  });

  async function provision(name: string, projectId?: string) {
    const session = await api.json<SessionDetail>('POST', '/api/sessions', {
      name,
      driver: 'fake',
      projectId,
    });
    await waitForSandboxStart(api, session.id);
    const sandbox = await server.app
      .get<Db>(DATABASE)
      .selectFrom('sandboxes')
      .select(['id', 'provider', 'provider_ref', 'volume_ref'])
      .where('id', '=', session.sandboxId ?? '')
      .executeTakeFirstOrThrow();
    expect(sandbox.provider).toBe('kubernetes');
    const podName = sandbox.provider_ref ?? '';
    const pvcName = sandbox.volume_ref ?? '';
    const resources = kubernetes.store(namespace);
    const policy = resources.networkpolicies.get(podName) as V1NetworkPolicy | undefined;
    expect(policy?.spec?.egress?.[0]?.ports).toEqual([{ protocol: 'TCP', port: 3443 }]);
    expect(resources.persistentvolumeclaims.has(pvcName)).toBe(true);
    const pod = resources.pods.get(podName) as V1Pod | undefined;
    expect(pod?.spec?.schedulingGates).toEqual([]);
    const env = pod?.spec?.containers[0]?.env;
    expect(env).toContainEqual({ name: 'ORCH_SERVER_URL', value: 'wss://127.0.0.1:3443' });
    const ca = env?.find(({ name }) => name === RUNNER_CA_CERT_ENV)?.value;
    expect(ca).toMatch(/^-----BEGIN CERTIFICATE-----/);
    const token = env?.find(({ name }) => name === 'ORCH_RUNNER_TOKEN')?.value;
    if (pod === undefined || token === undefined)
      throw new Error('test pod or runner token missing');
    pod.status = {
      phase: 'Running',
      podIP: '192.0.2.1',
      containerStatuses: [
        {
          name: 'runner',
          ready: true,
          image: 'runner:test',
          imageID: 'test',
          restartCount: 0,
          state: { running: { startedAt: new Date() } },
        },
      ],
    };
    return { session, pod, podName, pvcName, sandboxId: sandbox.id, token, ca };
  }

  function fakeRunner(sandboxId: string, token: string, ca: string | undefined) {
    const runner = new FakeRunner(server.runnerTlsUrl ?? '', sandboxId, token, ca);
    runners.push(runner);
    return runner;
  }

  it('authenticates the Pod by its address, then retains the PVC until Delete', async () => {
    const { session, pod, podName, pvcName, sandboxId, token, ca } =
      await provision('Kubernetes stop');
    await expect(fakeRunner(sandboxId, token, ca).connect()).rejects.toThrow('HTTP 401');
    if (pod.status === undefined) throw new Error('Pod status missing');
    pod.status.podIP = '127.0.0.1';

    const runner = fakeRunner(sandboxId, token, ca);
    await runner.connect();
    expect((await runner.nextCommand('session.attach')).sessionId).toBe(session.id);
    await runner.emit(session.id, 2, [
      {
        type: 'session.ready',
        payload: { driver: 'fake', workdir: '/data/workspace', runnerVersion: 'test' },
      },
    ]);

    const path = `/api/sessions/${session.id}`;
    expect((await api.request('POST', `${path}/stop`)).status).toBe(202);
    await runner.nextCommand('session.detach');
    await runner.emit(session.id, 3, [
      {
        type: 'session.detached',
        payload: { reason: 'stop_requested' },
      },
    ]);
    await waitFor(
      async () =>
        (await api.json<SessionDetail>('GET', path)).status === 'stopped' ? true : undefined,
      'Kubernetes session stopped',
    );

    const resources = kubernetes.store(namespace);
    expect(resources.pods.has(podName)).toBe(false);
    expect(resources.networkpolicies.has(podName)).toBe(false);
    expect(resources.persistentvolumeclaims.has(pvcName)).toBe(true);
    expect((await api.request('DELETE', path)).status).toBe(204);
    expect(resources.persistentvolumeclaims.has(pvcName)).toBe(false);
  });

  it('persists an OOM crash reported by the Pod status', async () => {
    const { session, pod, sandboxId, token, ca } = await provision('Kubernetes OOM');
    if (pod.status === undefined) throw new Error('Pod status missing');
    pod.status.podIP = '127.0.0.1';
    const runner = fakeRunner(sandboxId, token, ca);
    await runner.connect();
    await runner.nextCommand('session.attach');
    const runnerStatus = pod.status.containerStatuses?.[0];
    if (runnerStatus === undefined) throw new Error('Runner status missing');
    pod.status.phase = 'Failed';
    runnerStatus.state = { terminated: { reason: 'OOMKilled', exitCode: 137 } };

    const path = `/api/sessions/${session.id}`;
    await waitFor(
      async () =>
        (await api.json<SessionDetail>('GET', path)).status === 'crashed' ? true : undefined,
      'Kubernetes OOM projected',
    );
    const { events } = await api.json<EventsPage>('GET', `${path}/events`);
    const crash = events.find(({ type }) => type === 'session.crashed');
    expect(crash?.payload).toMatchObject({ oomKilled: true, exitCode: 137 });
    expect((await api.request('DELETE', path)).status).toBe(204);
  });

  it('serves stdio MCP settings to the authenticated Pod over HTTPS', async () => {
    const project = await createProject(api);
    const mcpServers: ProjectMcpServer[] = [
      { name: 'local', type: 'stdio', command: 'node', args: ['fixture.mjs'], env: [] },
    ];
    expect(
      (
        await api.request('PATCH', `/api/projects/${project.id}`, {
          settings: { mcpServers },
        })
      ).status,
    ).toBe(200);
    const { session, pod, sandboxId, token, ca } = await provision('Kubernetes MCP', project.id);
    if (pod.status === undefined) throw new Error('Pod status missing');
    pod.status.podIP = '127.0.0.1';
    const runner = fakeRunner(sandboxId, token, ca);
    await runner.connect([], ['environment', 'project.mcp']);
    await runner.nextCommand('session.attach');

    const requestId = randomUUID();
    const body = JSON.stringify({ requestId, includeMcp: true });
    const response = await new Promise<{ status: number | undefined; text: string }>(
      (resolve, reject) => {
        const req = request(
          new URL(runnerEnvironmentPath(session.id), server.runnerTlsUrl ?? ''),
          {
            method: 'POST',
            ca,
            headers: {
              authorization: `Bearer ${token}`,
              'content-type': 'application/json',
              'content-length': Buffer.byteLength(body),
            },
          },
          (incoming) => {
            let text = '';
            incoming.setEncoding('utf8');
            incoming.on('data', (chunk: string) => {
              text += chunk;
            });
            incoming.once('error', reject);
            incoming.once('end', () => {
              resolve({ status: incoming.statusCode, text });
            });
          },
        );
        req.once('error', reject);
        req.end(body);
      },
    );
    expect(response.status).toBe(200);
    expect(RunnerProjectEnvironmentResponseSchema.parse(JSON.parse(response.text))).toEqual({
      requestId,
      variables: [],
      mcpServers,
    });
  });
});
