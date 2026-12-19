import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import {
  createServer,
  type IncomingHttpHeaders,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { SANDBOX_RUNNER_EPOCH, SANDBOX_RUNNER_EPOCH_LABEL } from '@app/protocol';
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  DockerSandboxError,
  DockerSandboxProvider,
  mapContainerState,
  sandboxContainerName,
  sandboxVolumeName,
} from './docker-sandbox-provider.js';
import {
  createSandbox,
  SandboxImageError,
  SandboxImageIncompatibleError,
  SandboxImageMissingError,
  type SandboxSpec,
} from './sandbox-provider.js';

/** A request received by the fake Docker API. */
interface Recorded {
  method: string;
  url: string;
  body: string;
  headers: IncomingHttpHeaders;
}

/** Response of the fake Docker API. */
interface Reply {
  status: number;
  json?: unknown;
  headers?: Record<string, string>;
  stream?: string;
  startStream?: (response: ServerResponse) => void;
}

type Route = (req: Recorded) => Reply | undefined;

const INSTANCE = 'unit-instance';
const SANDBOX_ID = '0b8f6c1e-5d2a-4c3b-9e7f-1a2b3c4d5e6f';
const SECRET = 'tok_super-secret-runner-token-value';
const CONTAINER = sandboxContainerName(SANDBOX_ID);
const VOLUME = sandboxVolumeName(SANDBOX_ID);

const ownLabels = {
  'orch.managed': 'true',
  'orch.instance': INSTANCE,
  'orch.sandbox.id': SANDBOX_ID,
  'orch.role': 'sandbox',
};

function inspectBody(
  labels: Record<string, string>,
  state: Record<string, unknown> = {},
  env: string[] = [],
) {
  return {
    Id: 'abc',
    Config: { Labels: labels, Env: env },
    State: {
      Status: 'running',
      Running: true,
      OOMKilled: false,
      ExitCode: 0,
      Error: '',
      StartedAt: '2026-12-10T10:00:00.123456789Z',
      FinishedAt: '0001-01-01T00:00:00Z',
      ...state,
    },
  };
}

const spec: SandboxSpec = {
  sandboxId: SANDBOX_ID,
  image: 'orch-sandbox:test',
  env: { ORCH_RUNNER_TOKEN: SECRET, ORCH_SERVER_URL: 'http://server:8080' },
  resources: { cpus: 1.5, memoryBytes: 512 * 1024 * 1024, pidsLimit: 256 },
};

let server: Server;
let requests: Recorded[] = [];
let routes: Route[] = [];
let provider: DockerSandboxProvider;
const dockerLog = vi.fn<(message: string) => void>();

function route(method: string, path: string | RegExp, reply: Reply): void {
  routes.push((req) => {
    const p = req.url.split('?')[0] ?? '';
    const matches = typeof path === 'string' ? p === path : path.test(p);
    return req.method === method && matches ? reply : undefined;
  });
}

beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const recorded: Recorded = {
        method: req.method ?? '',
        url: req.url ?? '',
        body: Buffer.concat(chunks).toString(),
        headers: req.headers,
      };
      requests.push(recorded);
      let reply: Reply = { status: 500, json: { message: `no fake route for ${recorded.url}` } };
      for (const r of routes) {
        const found = r(recorded);
        if (found !== undefined) {
          reply = found;
          break;
        }
      }
      res.writeHead(reply.status, { 'content-type': 'application/json', ...reply.headers });
      if (reply.startStream !== undefined) reply.startStream(res);
      else res.end(reply.stream ?? (reply.json === undefined ? '' : JSON.stringify(reply.json)));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  provider = new DockerSandboxProvider({
    dockerHost: `tcp://127.0.0.1:${port}`,
    network: 'orch-sandboxes',
    instanceId: INSTANCE,
    logger: { log: dockerLog, warn: vi.fn() },
  });
});

afterAll(async () => {
  await new Promise<void>((resolve) =>
    server.close(() => {
      resolve();
    }),
  );
});

beforeEach(() => {
  requests = [];
  routes = [];
  dockerLog.mockClear();
});

describe('daemon startup prerequisites', () => {
  const rootless = {
    SecurityOptions: ['name=rootless', 'name=seccomp,profile=builtin'],
    CgroupVersion: '2',
    CgroupDriver: 'systemd',
    CpuCfsQuota: true,
    MemoryLimit: true,
    SwapLimit: true,
    PidsLimit: true,
  };

  it('accepts a rootless daemon with delegated controllers and seccomp', async () => {
    route('GET', '/info', { status: 200, json: rootless });
    await expect(provider.checkPrerequisites('hardened')).resolves.toBeUndefined();
  });

  it.each([
    [{ CgroupVersion: '1' }, /cgroup v2 with the systemd driver/],
    [{ CgroupDriver: 'none' }, /cgroup v2 with the systemd driver/],
    [{ CpuCfsQuota: false }, /delegate the cpu, memory and pids controllers/],
    [{ PidsLimit: false }, /delegate the cpu, memory and pids controllers/],
    [{ SecurityOptions: ['name=rootless'] }, /require Docker seccomp support/],
  ])('refuses missing prerequisites (%j)', async (missing, message) => {
    route('GET', '/info', { status: 200, json: { ...rootless, ...missing } });
    await expect(provider.checkPrerequisites('hardened')).rejects.toThrow(message);
  });

  it('diagnoses a proxy that denies info', async () => {
    route('GET', '/info', { status: 403 });
    await expect(provider.checkPrerequisites('standard')).rejects.toThrow(
      /proxy permissions and allowlist/,
    );
  });
});

describe('reachability probe', () => {
  it('sends one ping, never a container scan, and honours the caller deadline', async () => {
    route('GET', '/_ping', { status: 200, stream: 'OK' });
    await provider.probe(AbortSignal.timeout(2000));
    expect(requests.map(({ method, url }) => [method, url])).toEqual([['GET', '/_ping']]);
    const hung: Reply = { status: 200, startStream: () => undefined };
    routes = [];
    route('GET', '/_ping', hung);
    await expect(provider.probe(AbortSignal.timeout(50))).rejects.toThrow();
  });
});

describe('live resource changes', () => {
  it('sets only CPU and memory constraints on the owned sandbox', async () => {
    route('GET', `/containers/${CONTAINER}/json`, { status: 200, json: inspectBody(ownLabels) });
    route('POST', `/containers/${CONTAINER}/update`, { status: 200, json: { Warnings: [] } });
    const limits = { cpus: 3.125, memoryBytes: 4 * 1024 ** 3 };
    await expect(provider.resize(SANDBOX_ID, limits)).resolves.toBe('applied');
    expect(requests.map(({ method, url }) => [method, url])).toEqual([
      ['GET', `/containers/${CONTAINER}/json`],
      ['POST', `/containers/${CONTAINER}/update`],
    ]);
    expect(JSON.parse(requests[1]!.body)).toEqual({
      NanoCpus: 3_125_000_000,
      Memory: limits.memoryBytes,
      MemorySwap: limits.memoryBytes,
    });
  });

  it('refuses a sandbox belonging to another installation before updating it', async () => {
    route('GET', `/containers/${CONTAINER}/json`, {
      status: 200,
      json: inspectBody({ ...ownLabels, 'orch.instance': 'other-instance' }),
    });
    await expect(
      provider.resize(SANDBOX_ID, { cpus: 3, memoryBytes: 4 * 1024 ** 3 }),
    ).rejects.toThrow();
    expect(requests.map(({ method }) => method)).toEqual(['GET']);
  });
});

describe('runner image compatibility', () => {
  it('lets provisioning retry when Docker cannot inspect the image', async () => {
    route('GET', '/images/test:current/json', {
      status: 500,
      json: { message: 'Docker is temporarily unavailable' },
    });

    const inspection = provider.resolveRunnerImage('test:current', false);
    await expect(inspection).rejects.toThrow(
      'Could not inspect the sandbox image on the Docker host',
    );
    await expect(inspection).rejects.not.toBeInstanceOf(SandboxImageError);
  });

  it('stamps the same epoch for base and agents images', async () => {
    const dockerfile = await readFile(
      new URL('../../../../images/sandbox/Dockerfile', import.meta.url),
      'utf8',
    );
    expect(dockerfile.split('FROM runtime AS agents')[0]).toContain(
      `${SANDBOX_RUNNER_EPOCH_LABEL}="${SANDBOX_RUNNER_EPOCH}"`,
    );
  });

  it('rejects missing and unstamped images and selects a current image by ID', async () => {
    const imageId = `sha256:${'a'.repeat(64)}`;
    route('GET', '/images/test:old/json', { status: 200, json: { Id: imageId } });
    route('GET', '/images/test:missing/json', { status: 404 });
    route('GET', '/images/test:current/json', {
      status: 200,
      json: {
        Id: imageId,
        Config: { Labels: { [SANDBOX_RUNNER_EPOCH_LABEL]: SANDBOX_RUNNER_EPOCH } },
      },
    });
    await expect(provider.resolveRunnerImage('test:old', true)).rejects.toBeInstanceOf(
      SandboxImageIncompatibleError,
    );
    await expect(provider.resolveRunnerImage('test:missing', false)).rejects.toBeInstanceOf(
      SandboxImageMissingError,
    );
    await expect(provider.resolveRunnerImage('test:current', false)).resolves.toBe(imageId);
    expect(requests.map(({ method }) => method)).toEqual(['GET', 'GET', 'GET']);
  });
});

describe('project images (fake Docker API)', () => {
  const imageId = `sha256:${'a'.repeat(64)}`;
  const baseId = `sha256:${'b'.repeat(64)}`;
  const base = 'orch-sandbox:test';
  const reference = 'registry.example.test:5000/org/tools:v1';
  const buildTag = /^\/images\/orch-project-sandbox:[a-f0-9]{64}\/json$/;
  const config = { User: 'agent', Entrypoint: ['node', '/opt/runner/runner.mjs'] };
  const image = (Id: string, Layers: string[]) => ({ Id, RootFS: { Layers }, Config: config });
  const signal = () => new AbortController().signal;
  const login = {
    username: 'test-user',
    password: 'registry-fixture-x',
    registry: 'registry.example.test:5000',
  };

  beforeEach(() => {
    route('GET', `/images/${base}/json`, { status: 200, json: image(baseId, ['base-layer']) });
  });

  it('pulls with auth in the Docker header only and returns the verified image id', async () => {
    route('POST', '/images/create', { status: 200, stream: '{"status":"Pulled"}\n' });
    route('GET', `/images/${reference}/json`, {
      status: 200,
      json: image(imageId, ['base-layer', 'custom-layer']),
    });
    await expect(provider.pullImage(reference, base, login, signal())).resolves.toBe(imageId);
    const pull = requests.find((request) => request.method === 'POST')!;
    expect(new URL(pull.url, 'http://docker').searchParams).toEqual(
      new URLSearchParams({ fromImage: 'registry.example.test:5000/org/tools', tag: 'v1' }),
    );
    expect(pull.body).not.toContain(login.password);
    expect(pull.url).not.toContain(login.password);
    const header = pull.headers['x-registry-auth'] as string;
    expect(header).toMatch(/^[a-zA-Z0-9_-]+=$/);
    expect(JSON.parse(Buffer.from(header, 'base64url').toString())).toEqual({
      username: login.username,
      password: login.password,
      serveraddress: login.registry,
    });
  });

  it('refuses a matching entrypoint on an unrelated image', async () => {
    route('POST', '/images/create', { status: 200, stream: '{"status":"Pulled"}\n' });
    route('GET', `/images/${reference}/json`, { status: 200, json: image(imageId, ['other']) });
    await expect(provider.pullImage(reference, base, null, signal())).rejects.toThrow(
      `FROM ${base}`,
    );
    expect(
      requests.find((request) => request.method === 'POST')?.headers['x-registry-auth'],
    ).toBeUndefined();
  });

  it('does not expose registry-provided error strings', async () => {
    route('POST', '/images/create', {
      status: 200,
      stream: JSON.stringify({ errorDetail: { message: login.password } }),
    });
    await expect(provider.pullImage(reference, base, login, signal())).rejects.toThrow(
      `Could not pull sandbox image ${reference}. Check the reference and registry login.`,
    );
  });

  it.each([
    { operation: 'pull', deadlineMs: 120_000, abort: 'deadline', message: /pull.*2-minute limit/i },
    {
      operation: 'build',
      deadlineMs: 180_000,
      abort: 'deadline',
      message: /build.*3-minute limit/i,
    },
    {
      operation: 'build',
      deadlineMs: 180_000,
      abort: 'attempt',
      message: /Dockerfile build failed/,
    },
  ])('reports $operation $abort correctly', async ({ operation, deadlineMs, abort, message }) => {
    const deadline = new AbortController();
    const attempt = new AbortController();
    const originalTimeout = AbortSignal.timeout.bind(AbortSignal);
    const timeout = vi
      .spyOn(AbortSignal, 'timeout')
      .mockImplementation((ms) => (ms === deadlineMs ? deadline.signal : originalTimeout(ms)));
    onTestFinished(() => {
      timeout.mockRestore();
    });
    const isBuild = operation === 'build';
    const path = isBuild ? '/build' : '/images/create';
    if (isBuild) route('GET', buildTag, { status: 404 });
    const started = new Promise<ServerResponse>((resolve) => {
      route('POST', path, {
        status: 200,
        startStream: (res) => {
          res.write('{"stream":"Installing tools\\n"}\n');
          resolve(res);
        },
      });
    });
    const onOutput = vi.fn();
    const pending = isBuild
      ? provider.buildImage(
          {
            projectId: SANDBOX_ID,
            context: Buffer.from('fake archive'),
            dockerfile: 'Dockerfile',
            resources: spec.resources,
            onOutput,
          },
          base,
          attempt.signal,
        )
      : provider.pullImage(reference, base, login, attempt.signal);
    const error = pending.catch((error: unknown) => error);
    const response = await started;
    const closed = once(response, 'close');
    (abort === 'deadline' ? deadline : attempt).abort();
    await closed;
    const result = await error;
    expect(result).toBeInstanceOf(SandboxImageError);
    expect((result as SandboxImageError).message).toMatch(message);
    if (isBuild && abort === 'deadline') {
      expect(onOutput).toHaveBeenCalledWith(expect.stringMatching(/build.*3-minute limit/i));
    } else {
      expect(onOutput).not.toHaveBeenCalledWith(expect.stringMatching(/minute limit/i));
    }
  });

  it('builds once, keeps output, and scopes the cache to the project and build context', async () => {
    let builtTag: string | null = null;
    routes.push((request) => {
      const url = new URL(request.url, 'http://docker');
      if (request.method === 'POST' && url.pathname === '/build') {
        builtTag = url.searchParams.get('t');
        return { status: 200, stream: '{"stream":"Installing tools\\n"}\n' };
      }
      if (buildTag.test(url.pathname)) {
        return url.pathname === `/images/${builtTag}/json`
          ? { status: 200, json: image(imageId, ['base-layer', 'custom-layer']) }
          : { status: 404 };
      }
      return undefined;
    });
    const onOutput = vi.fn();
    const build = {
      projectId: SANDBOX_ID,
      context: Buffer.from('fake archive'),
      dockerfile: 'dev/Dockerfile',
      resources: spec.resources,
      onOutput,
    };
    await expect(provider.buildImage(build, base, signal())).resolves.toEqual({
      image: imageId,
      cached: false,
    });
    await expect(provider.buildImage(build, base, signal())).resolves.toEqual({
      image: imageId,
      cached: true,
    });
    expect(onOutput).toHaveBeenCalledExactlyOnceWith('Installing tools\n');
    const previousTag = builtTag;
    await expect(
      provider.buildImage({ ...build, context: Buffer.from('new commit') }, base, signal()),
    ).resolves.toMatchObject({ cached: false });
    expect(builtTag).not.toBe(previousTag);
    const builds = requests.filter((request) => request.url.startsWith('/build?'));
    expect(builds).toHaveLength(2);
    expect(builds[0]?.body).toBe('fake archive');
    expect(builds[0]?.headers['x-registry-auth']).toBeUndefined();
    const options = new URL(builds[0]!.url, 'http://docker').searchParams;
    expect(options.get('dockerfile')).toBe('dev/Dockerfile');
    expect(options.get('pull')).toBe('false');
    expect(JSON.parse(options.get('labels') ?? '{}')).toMatchObject({ 'orch.managed': 'true' });
  });

  it.each([true, false])(
    'checks that the runner exists before start (present=%s)',
    async (present) => {
      route('GET', `/containers/${CONTAINER}/json`, {
        status: 200,
        json: inspectBody({ ...ownLabels, 'orch.verify-runner': 'true' }, { Running: false }),
      });
      route(
        'HEAD',
        `/containers/${CONTAINER}/archive`,
        present
          ? {
              status: 200,
              headers: {
                'x-docker-container-path-stat': Buffer.from(
                  JSON.stringify({ size: 1024, mode: 0o644 }),
                ).toString('base64'),
              },
            }
          : { status: 404 },
      );
      route('POST', `/containers/${CONTAINER}/start`, { status: 204 });
      if (present) await provider.start(SANDBOX_ID);
      else
        await expect(provider.start(SANDBOX_ID)).rejects.toThrow(
          'Could not verify the official runner',
        );
      expect(requests.some((request) => request.method === 'POST')).toBe(present);
    },
  );
});

describe('DockerSandboxProvider (fake Docker API)', () => {
  it('creates a labeled volume, then the container, keeping env out of URLs', async () => {
    const imageId = `sha256:${'a'.repeat(64)}`;
    route('GET', `/images/${spec.image}/json`, {
      status: 200,
      json: {
        Id: imageId,
        Config: { Labels: { [SANDBOX_RUNNER_EPOCH_LABEL]: SANDBOX_RUNNER_EPOCH } },
      },
    });
    route('POST', '/volumes/create', { status: 201, json: { Name: VOLUME } });
    route('GET', `/volumes/${VOLUME}`, { status: 200, json: { Name: VOLUME, Labels: ownLabels } });
    route('POST', '/containers/create', { status: 201, json: { Id: 'abc', Warnings: [] } });

    const handle = await createSandbox(
      provider,
      { ...spec, command: ['sleep', 'infinity'] },
      false,
    );
    expect(handle).toEqual({ sandboxId: SANDBOX_ID, providerRef: CONTAINER, volumeRef: VOLUME });

    expect(requests.map((r) => `${r.method} ${r.url.split('?')[0] ?? ''}`)).toEqual([
      `GET /images/${spec.image}/json`,
      'POST /volumes/create',
      `GET /volumes/${VOLUME}`,
      'POST /containers/create',
    ]);
    for (const r of requests) {
      expect(r.url).not.toContain(SECRET);
      expect(r.url).not.toContain('ORCH_RUNNER_TOKEN');
    }
    const create = requests[3]!;
    expect(new URL(create.url, 'http://x').searchParams.toString()).toBe(`name=${CONTAINER}`);

    const volumeBody = JSON.parse(requests[1]!.body) as Record<string, unknown>;
    expect(volumeBody).toEqual({ Name: VOLUME, Labels: ownLabels });

    const body = JSON.parse(create.body) as {
      Image: string;
      Env: string[];
      Cmd: string[];
      Labels: Record<string, string>;
      HostConfig: Record<string, unknown>;
    };
    expect(body).not.toHaveProperty('name');
    expect(body).not.toHaveProperty('_query');
    expect(body.Image).toBe(imageId);
    expect(body.Env).toEqual([`ORCH_RUNNER_TOKEN=${SECRET}`, 'ORCH_SERVER_URL=http://server:8080']);
    expect(body.Cmd).toEqual(['sleep', 'infinity']);
    expect(body.Labels).toEqual({ ...ownLabels, 'orch.sandbox.image': spec.image });
    expect(dockerLog).toHaveBeenCalledWith(
      `Created sandbox container ${CONTAINER} (image ${spec.image}, ID ${imageId})`,
    );
    expect(body.HostConfig).toEqual({
      NetworkMode: 'orch-sandboxes',
      CapDrop: ['ALL'],
      CapAdd: ['CHOWN', 'DAC_OVERRIDE', 'FOWNER', 'FSETID', 'SETGID', 'SETUID'],
      Mounts: [{ Type: 'volume', Source: VOLUME, Target: '/data' }],
      Memory: 512 * 1024 * 1024,
      MemorySwap: 512 * 1024 * 1024,
      NanoCpus: 1_500_000_000,
      PidsLimit: 256,
      Init: true,
      RestartPolicy: { Name: 'no' },
      LogConfig: { Type: 'json-file', Config: { 'max-size': '10m', 'max-file': '3' } },
      Privileged: false,
      PublishAllPorts: false,
    });
  });

  it('creates a hardened sandbox with no escalation, capabilities or writable root', async () => {
    route('GET', '/info', {
      status: 200,
      json: {
        SecurityOptions: ['name=seccomp,profile=builtin'],
        CpuCfsQuota: true,
        MemoryLimit: true,
        SwapLimit: true,
        PidsLimit: true,
      },
    });
    route('POST', '/volumes/create', { status: 201, json: { Name: VOLUME } });
    route('GET', `/volumes/${VOLUME}`, { status: 200, json: { Name: VOLUME, Labels: ownLabels } });
    route('POST', '/containers/create', { status: 201, json: { Id: 'abc' } });

    await provider.create({ ...spec, profile: 'hardened' });

    const body = JSON.parse(requests[3]!.body) as { HostConfig: Record<string, unknown> };
    expect(body).toMatchObject({
      User: '1001:1001',
      Env: [`ORCH_RUNNER_TOKEN=${SECRET}`, 'ORCH_SERVER_URL=http://server:8080', 'HOME=/tmp'],
      HostConfig: {
        CapDrop: ['ALL'],
        ReadonlyRootfs: true,
        SecurityOpt: ['no-new-privileges', 'seccomp=builtin'],
        Tmpfs: { '/tmp': 'rw,nosuid,nodev,mode=1777,size=256m' },
        Mounts: [{ Type: 'volume', Source: VOLUME, Target: '/data' }],
        PidsLimit: 256,
      },
    });
    expect(body.HostConfig).not.toHaveProperty('CapAdd');
  });

  it('recreates compute on the existing workspace without creating a volume', async () => {
    route('GET', `/volumes/${VOLUME}`, { status: 200, json: { Name: VOLUME, Labels: ownLabels } });
    route('POST', '/containers/create', { status: 201, json: { Id: 'abc', Warnings: [] } });
    const handle = await provider.create({ ...spec, existingVolumeRef: VOLUME });
    expect(handle.volumeRef).toBe(VOLUME);
    expect(requests.map(({ method, url }) => `${method} ${url.split('?')[0]}`)).toEqual([
      `GET /volumes/${VOLUME}`,
      'POST /containers/create',
    ]);
  });

  it('refuses to wake when the workspace volume is missing', async () => {
    route('GET', `/volumes/${VOLUME}`, { status: 404 });
    await expect(provider.create({ ...spec, existingVolumeRef: VOLUME })).rejects.toThrow();
    expect(requests.map(({ method }) => method)).toEqual(['GET']);
  });

  it('omits Cmd when no command override is given', async () => {
    route('POST', '/volumes/create', { status: 201, json: { Name: VOLUME } });
    route('GET', `/volumes/${VOLUME}`, { status: 200, json: { Name: VOLUME, Labels: ownLabels } });
    route('POST', '/containers/create', { status: 201, json: { Id: 'abc' } });
    await provider.create(spec);
    const body = JSON.parse(requests[2]!.body) as Record<string, unknown>;
    expect(body).not.toHaveProperty('Cmd');
  });

  it('returns the existing handle on a 409 for the same provision attempt', async () => {
    route('POST', '/volumes/create', { status: 201, json: { Name: VOLUME } });
    route('GET', `/volumes/${VOLUME}`, { status: 200, json: { Name: VOLUME, Labels: ownLabels } });
    route('POST', '/containers/create', { status: 409, json: { message: 'Conflict' } });
    route('GET', `/containers/${CONTAINER}/json`, {
      status: 200,
      json: inspectBody(ownLabels, {}, [`ORCH_RUNNER_TOKEN=${SECRET}`]),
    });
    await expect(provider.create(spec)).resolves.toMatchObject({ providerRef: CONTAINER });
    await expect(
      provider.create({
        ...spec,
        env: { ...spec.env, ORCH_RUNNER_TOKEN: 'another-attempt-token' },
      }),
    ).rejects.toThrow(/another provision attempt/);
  });

  it('refuses a 409 container of another installation', async () => {
    route('POST', '/volumes/create', { status: 201, json: { Name: VOLUME } });
    route('GET', `/volumes/${VOLUME}`, { status: 200, json: { Name: VOLUME, Labels: ownLabels } });
    route('POST', '/containers/create', { status: 409, json: { message: 'Conflict' } });
    route('GET', `/containers/${CONTAINER}/json`, {
      status: 200,
      json: inspectBody({ ...ownLabels, 'orch.instance': 'someone-else' }),
    });
    await expect(provider.create(spec)).rejects.toThrow(/not managed by this installation/);
  });

  it('refuses an existing volume of another installation before creating the container', async () => {
    route('POST', '/volumes/create', { status: 201, json: { Name: VOLUME } });
    route('GET', `/volumes/${VOLUME}`, { status: 200, json: { Name: VOLUME, Labels: {} } });
    await expect(provider.create(spec)).rejects.toThrow(/volume with this name is not managed/);
    expect(requests.some((r) => r.url.startsWith('/containers/create'))).toBe(false);
  });

  it('wraps Docker errors with operation and sandbox id, redacting env values', async () => {
    route('POST', '/volumes/create', { status: 201, json: { Name: VOLUME } });
    route('GET', `/volumes/${VOLUME}`, { status: 200, json: { Name: VOLUME, Labels: ownLabels } });
    route('POST', '/containers/create', {
      status: 400,
      json: { message: `invalid env ORCH_RUNNER_TOKEN=${SECRET}` },
    });
    const error = await provider.create(spec).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DockerSandboxError);
    const err = error as DockerSandboxError;
    expect(err.message).toContain('create');
    expect(err.message).toContain(SANDBOX_ID);
    expect(err.message).toContain('[redacted]');
    expect(err.message).not.toContain(SECRET);
    expect(err.statusCode).toBe(400);
    expect(err.cause).toBeUndefined();
    expect(JSON.stringify(err)).not.toContain(SECRET);
  });

  it('validates the spec without calling Docker or echoing env values', async () => {
    await expect(provider.create({ ...spec, sandboxId: '../../exec' })).rejects.toThrow(/UUID/);
    await expect(provider.create({ ...spec, env: { 'BAD=KEY': SECRET } })).rejects.toThrow(
      /BAD=KEY/,
    );
    const err = (await provider
      .create({ ...spec, env: { 'BAD KEY': SECRET } })
      .catch((e: unknown) => e)) as Error;
    expect(err.message).not.toContain(SECRET);
    await expect(
      provider.create({ ...spec, resources: { ...spec.resources, memoryBytes: 0 } }),
    ).rejects.toThrow(/memoryBytes/);
    await expect(provider.create({ ...spec, command: [] })).rejects.toThrow(/command/);
    await expect(provider.start('not-a-uuid')).rejects.toThrow(/UUID/);
    expect(requests).toEqual([]);
  });

  it('start ignores 304 and fails on a missing container', async () => {
    route('GET', `/containers/${CONTAINER}/json`, { status: 200, json: inspectBody(ownLabels) });
    route('POST', `/containers/${CONTAINER}/start`, { status: 304 });
    await expect(provider.start(SANDBOX_ID)).resolves.toBeUndefined();

    routes = [];
    route('GET', `/containers/${CONTAINER}/json`, { status: 404, json: { message: 'nope' } });
    await expect(provider.start(SANDBOX_ID)).rejects.toThrow(/does not exist/);
  });

  it('stop passes the timeout and ignores 304 and 404', async () => {
    route('GET', `/containers/${CONTAINER}/json`, { status: 200, json: inspectBody(ownLabels) });
    route('POST', `/containers/${CONTAINER}/stop`, { status: 304 });
    await provider.stop(SANDBOX_ID, 7);
    expect(requests.at(-1)?.url).toBe(`/containers/${CONTAINER}/stop?t=7`);

    routes = [];
    route('GET', `/containers/${CONTAINER}/json`, { status: 200, json: inspectBody(ownLabels) });
    route('POST', `/containers/${CONTAINER}/stop`, { status: 404, json: { message: 'gone' } });
    await expect(provider.stop(SANDBOX_ID, 7)).resolves.toBeUndefined();

    routes = [];
    requests = [];
    route('GET', `/containers/${CONTAINER}/json`, { status: 404, json: { message: 'gone' } });
    await expect(provider.stop(SANDBOX_ID, 7)).resolves.toBeUndefined();
    expect(requests).toHaveLength(1);
  });

  it('remove force-removes, ignores 404, and checks volume labels', async () => {
    route('GET', `/containers/${CONTAINER}/json`, { status: 200, json: inspectBody(ownLabels) });
    route('DELETE', `/containers/${CONTAINER}`, { status: 404, json: { message: 'gone' } });
    route('GET', `/volumes/${VOLUME}`, { status: 200, json: { Name: VOLUME, Labels: ownLabels } });
    route('DELETE', `/volumes/${VOLUME}`, { status: 404, json: { message: 'gone' } });
    await provider.remove(SANDBOX_ID, { removeVolume: true });
    expect(requests.map((r) => `${r.method} ${r.url}`)).toEqual([
      `GET /containers/${CONTAINER}/json`,
      `DELETE /containers/${CONTAINER}?force=true`,
      `GET /volumes/${VOLUME}`,
      `DELETE /volumes/${VOLUME}`,
    ]);

    routes = [];
    requests = [];
    route('GET', `/containers/${CONTAINER}/json`, { status: 404, json: { message: 'gone' } });
    await provider.remove(SANDBOX_ID, { removeVolume: false });
    expect(requests).toHaveLength(1);

    routes = [];
    requests = [];
    route('GET', `/containers/${CONTAINER}/json`, { status: 404, json: { message: 'gone' } });
    route('GET', `/volumes/${VOLUME}`, {
      status: 200,
      json: { Name: VOLUME, Labels: { ...ownLabels, 'orch.instance': 'other' } },
    });
    await expect(provider.remove(SANDBOX_ID, { removeVolume: true })).rejects.toThrow(
      /not managed/,
    );
    expect(requests.some((r) => r.method === 'DELETE')).toBe(false);
  });

  it('refuses to remove a container of another installation', async () => {
    route('GET', `/containers/${CONTAINER}/json`, {
      status: 200,
      json: inspectBody({ 'orch.managed': 'true' }),
    });
    await expect(provider.remove(SANDBOX_ID, { removeVolume: false })).rejects.toThrow(
      /not managed/,
    );
    expect(requests.some((r) => r.method === 'DELETE')).toBe(false);
  });

  it('inspect maps state and returns missing on 404', async () => {
    route('GET', `/containers/${CONTAINER}/json`, { status: 200, json: inspectBody(ownLabels) });
    await expect(provider.inspect(SANDBOX_ID)).resolves.toEqual({
      status: 'running',
      exitCode: null,
      oomKilled: false,
      error: null,
      startedAt: '2026-12-10T10:00:00.123456789Z',
      finishedAt: null,
    });
    routes = [];
    route('GET', `/containers/${CONTAINER}/json`, { status: 404, json: { message: 'gone' } });
    route('GET', `/volumes/${VOLUME}`, { status: 404, json: { message: 'gone' } });
    await expect(provider.inspect(SANDBOX_ID)).resolves.toMatchObject({
      status: 'missing',
      volumeMissing: true,
    });
  });

  it('only uses the configured network of the running container for the provisioned token', async () => {
    const networks: Record<string, { IPAddress: string; GlobalIPv6Address: string }> = {
      'orch-sandboxes': { IPAddress: '192.0.2.10', GlobalIPv6Address: '2001:db8::10' },
      other: { IPAddress: '192.0.2.20', GlobalIPv6Address: '2001:db8::20' },
    };
    const container = {
      ...inspectBody(ownLabels, {}, [`ORCH_RUNNER_TOKEN=${SECRET}`]),
      NetworkSettings: { Networks: networks },
    };
    route('GET', `/containers/${CONTAINER}/json`, { status: 200, json: container });
    await expect(provider.runnerAddresses(SANDBOX_ID, SECRET)).resolves.toEqual([
      '192.0.2.10',
      '2001:db8::10',
    ]);
    await expect(provider.runnerAddresses(SANDBOX_ID, 'another-attempt')).resolves.toEqual([]);

    // A disconnected network and a stopped container with stale addresses
    // are both insufficient to authenticate.
    delete networks['orch-sandboxes'];
    await expect(provider.runnerAddresses(SANDBOX_ID, SECRET)).resolves.toEqual([]);
    networks['orch-sandboxes'] = { IPAddress: '192.0.2.30', GlobalIPv6Address: '' };
    await expect(provider.runnerAddresses(SANDBOX_ID, SECRET)).resolves.toEqual(['192.0.2.30']);
    container.State.Status = 'exited';
    await expect(provider.runnerAddresses(SANDBOX_ID, SECRET)).resolves.toEqual([]);
    container.Config.Labels = { ...ownLabels, 'orch.instance': 'someone-else' };
    await expect(provider.runnerAddresses(SANDBOX_ID, SECRET)).rejects.toThrow(/not managed/);
  });

  it('list filters on managed and instance labels and inspects each container', async () => {
    route('GET', '/containers/json', {
      status: 200,
      json: [
        { Id: 'abc', Labels: ownLabels, State: 'exited' },
        { Id: 'def', Labels: { 'orch.managed': 'true', 'orch.instance': INSTANCE } },
      ],
    });
    route('GET', `/containers/${CONTAINER}/json`, {
      status: 200,
      json: inspectBody(ownLabels, { Status: 'exited', ExitCode: 3 }),
    });
    const listed = await provider.list();
    expect(listed).toEqual([
      {
        sandboxId: SANDBOX_ID,
        providerRef: CONTAINER,
        state: expect.objectContaining({ status: 'exited', exitCode: 3 }) as unknown,
      },
    ]);
    const query = new URL(requests[0]!.url, 'http://x').searchParams;
    expect(query.get('all')).toBe('true');
    expect(JSON.parse(query.get('filters') ?? '{}')).toEqual({
      label: ['orch.managed=true', `orch.instance=${INSTANCE}`],
    });
  });

  it('F13: aborts a Docker response that stalls after its headers', async ({ onTestFinished }) => {
    const stalling = createServer();
    await new Promise<void>((resolve) => stalling.listen(0, '127.0.0.1', resolve));
    const { port } = stalling.address() as AddressInfo;
    const requestTimeoutMs = 50;
    const bounded = new DockerSandboxProvider({
      dockerHost: `tcp://127.0.0.1:${port}`,
      network: 'test',
      instanceId: INSTANCE,
      requestTimeoutMs,
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    // Node's native deadline uses an internal timer outside Vitest's fake clock.
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
      const deadline = new AbortController();
      setTimeout(() => {
        deadline.abort();
      }, ms);
      return deadline.signal;
    });
    onTestFinished(async () => {
      timeout.mockRestore();
      vi.useRealTimers();
      stalling.closeAllConnections();
      await new Promise<void>((resolve) =>
        stalling.close(() => {
          resolve();
        }),
      );
    });

    const request = once(stalling, 'request');
    const pending = bounded.inspect(SANDBOX_ID).catch((error: unknown) => error);
    const [, response] = (await request) as [unknown, ServerResponse];
    const closed = once(response, 'close');
    response.writeHead(200, { 'content-type': 'application/json' });
    await new Promise<void>((resolve, reject) => {
      response.write('{', (error) => {
        if (error) reject(error);
        else resolve();
      });
    });

    expect(timeout).toHaveBeenCalledExactlyOnceWith(requestTimeoutMs);
    await vi.advanceTimersByTimeAsync(requestTimeoutMs);
    const error = await pending;
    expect(error).toBeInstanceOf(DockerSandboxError);
    expect((error as DockerSandboxError).message).toMatch(/deadline/i);
    await closed;
  }, 30_000);

  it('wraps connection errors', async () => {
    const offline = new DockerSandboxProvider({
      dockerHost: 'tcp://127.0.0.1:1',
      network: 'n',
      instanceId: INSTANCE,
    });
    await expect(offline.inspect(SANDBOX_ID)).rejects.toThrow(
      new RegExp(`inspect failed for sandbox ${SANDBOX_ID}: .*ECONNREFUSED`),
    );
  });
});

describe('mapContainerState', () => {
  const base = {
    Status: 'exited',
    Running: false,
    Paused: false,
    Restarting: false,
    OOMKilled: true,
    Dead: false,
    Pid: 0,
    ExitCode: 137,
    Error: '',
    StartedAt: '2026-12-10T10:00:00Z',
    FinishedAt: '2026-12-10T10:01:00Z',
  };

  it('maps an OOM-killed exit', () => {
    expect(mapContainerState(base)).toEqual({
      status: 'exited',
      exitCode: 137,
      oomKilled: true,
      error: null,
      startedAt: '2026-12-10T10:00:00Z',
      finishedAt: '2026-12-10T10:01:00Z',
    });
  });

  it('maps a never-started container', () => {
    expect(
      mapContainerState({
        ...base,
        Status: 'created',
        OOMKilled: false,
        ExitCode: 0,
        StartedAt: '0001-01-01T00:00:00Z',
        FinishedAt: '0001-01-01T00:00:00Z',
      }),
    ).toEqual({
      status: 'created',
      exitCode: null,
      oomKilled: false,
      error: null,
      startedAt: null,
      finishedAt: null,
    });
  });

  it('maps other statuses and keeps Docker errors', () => {
    for (const status of ['paused', 'restarting', 'removing', 'dead']) {
      expect(mapContainerState({ ...base, Status: status }).status).toBe('other');
    }
    expect(mapContainerState({ ...base, Error: 'boom' }).error).toBe('boom');
  });
});

describe('DockerSandboxProvider with a restricted network', () => {
  const RESTRICTED = 'orch-sandboxes-restricted';
  const OTHER_ID = '1c9f7d2f-6e3b-4d4c-8f80-2b3c4d5e6f70';
  let restricted: DockerSandboxProvider;

  beforeAll(() => {
    const { port } = server.address() as AddressInfo;
    restricted = new DockerSandboxProvider({
      dockerHost: `tcp://127.0.0.1:${port}`,
      network: 'orch-sandboxes',
      restrictedNetwork: RESTRICTED,
      instanceId: INSTANCE,
    });
  });

  /** The restricted network as an engine that enforces the isolated gateway reports it. */
  const isolatedNetwork = {
    Name: RESTRICTED,
    Internal: true,
    Labels: { 'orch.managed': 'true', 'orch.instance': INSTANCE },
    IPAM: { Config: [{ Subnet: '10.89.0.0/24', IPRange: '', Gateway: '' }] },
  };

  function createRoutes(network: unknown = isolatedNetwork): void {
    route('GET', `/networks/${RESTRICTED}`, { status: 200, json: network });
    route('POST', '/volumes/create', { status: 201, json: { Name: VOLUME } });
    route('GET', `/volumes/${VOLUME}`, { status: 200, json: { Name: VOLUME, Labels: ownLabels } });
    route('POST', '/containers/create', { status: 201, json: { Id: 'abc' } });
  }

  it('creates a restricted sandbox on the restricted network, others on the open one', async () => {
    createRoutes();
    await restricted.create({ ...spec, restrictedEgress: true });
    await restricted.create(spec);
    const modes = requests
      .filter((r) => r.url.startsWith('/containers/create'))
      .map((r) => (JSON.parse(r.body) as { HostConfig: { NetworkMode: string } }).HostConfig);
    expect(modes.map((config) => config.NetworkMode)).toEqual([RESTRICTED, 'orch-sandboxes']);
  });

  it.each([
    [
      'has an address of the Docker host (the engine ignored the isolated gateway)',
      { IPAM: { Config: [{ Subnet: '10.89.0.0/24', IPRange: '', Gateway: '10.89.0.1' }] } },
      /address of the Docker host \(10\.89\.0\.1\)/,
    ],
    ['is not internal', { Internal: false }, /not internal/],
    [
      'belongs to another installation',
      { Labels: { 'orch.managed': 'true', 'orch.instance': 'someone-else' } },
      /not managed by this installation/,
    ],
  ])(
    'refuses a restricted sandbox whose network %s, before creating anything',
    async (_what, change, message) => {
      createRoutes({ ...isolatedNetwork, ...change });
      await expect(restricted.create({ ...spec, restrictedEgress: true })).rejects.toThrow(message);
      expect(requests.map((r) => `${r.method} ${r.url.split('?')[0] ?? ''}`)).toEqual([
        `GET /networks/${RESTRICTED}`,
      ]);
    },
  );

  it('checks the restricted network on demand, and not for an open sandbox', async () => {
    createRoutes();
    await expect(restricted.checkRestrictedEgress()).resolves.toBeUndefined();
    requests = [];
    await restricted.create(spec);
    expect(requests.some((r) => r.url.startsWith('/networks/'))).toBe(false);
    routes = [];
    route('GET', `/networks/${RESTRICTED}`, { status: 404, json: { message: 'not found' } });
    await expect(restricted.checkRestrictedEgress()).rejects.toThrow(/404|not found/);
  });

  it('refuses a restricted sandbox when no restricted network is configured', async () => {
    createRoutes();
    await expect(provider.create({ ...spec, restrictedEgress: true })).rejects.toThrow(
      /no restricted network configured/,
    );
    expect(requests).toEqual([]);
    expect(
      () =>
        new DockerSandboxProvider({
          dockerHost: 'tcp://127.0.0.1:1',
          network: 'n',
          restrictedNetwork: ' ',
          instanceId: INSTANCE,
        }),
    ).toThrow(/restrictedNetwork/);
  });

  it('authenticates a runner on either network', async () => {
    const container = {
      ...inspectBody(ownLabels, {}, [`ORCH_RUNNER_TOKEN=${SECRET}`]),
      NetworkSettings: {
        Networks: { [RESTRICTED]: { IPAddress: '10.89.0.5', GlobalIPv6Address: '' } },
      },
    };
    route('GET', `/containers/${CONTAINER}/json`, { status: 200, json: container });
    await expect(restricted.runnerAddresses(SANDBOX_ID, SECRET)).resolves.toEqual(['10.89.0.5']);
    // The provider without a restricted network does not look there.
    await expect(provider.runnerAddresses(SANDBOX_ID, SECRET)).resolves.toEqual([]);
  });

  it('finds the running sandbox at an address on the restricted network only', async () => {
    const listed = (
      sandboxId: string,
      networks: Record<string, { IPAddress: string; GlobalIPv6Address: string }>,
      state = 'running',
    ) => ({
      Id: sandboxId,
      Labels: { ...ownLabels, 'orch.sandbox.id': sandboxId },
      State: state,
      NetworkSettings: { Networks: networks },
    });
    route('GET', '/containers/json', {
      status: 200,
      json: [
        listed(SANDBOX_ID, { 'orch-sandboxes': { IPAddress: '10.89.0.7', GlobalIPv6Address: '' } }),
        listed(OTHER_ID, {
          [RESTRICTED]: { IPAddress: '10.89.0.8', GlobalIPv6Address: 'fd00::8' },
        }),
        listed('not-a-uuid', { [RESTRICTED]: { IPAddress: '10.89.0.9', GlobalIPv6Address: '' } }),
      ],
    });
    await expect(restricted.sandboxAt('10.89.0.8')).resolves.toBe(OTHER_ID);
    await expect(restricted.sandboxAt('::ffff:10.89.0.8')).resolves.toBe(OTHER_ID);
    await expect(restricted.sandboxAt('FD00::8')).resolves.toBe(OTHER_ID);
    // On the open network, or a container without a valid sandbox id: none.
    await expect(restricted.sandboxAt('10.89.0.7')).resolves.toBeNull();
    await expect(restricted.sandboxAt('10.89.0.9')).resolves.toBeNull();
    const list = requests.find((r) => r.url.startsWith('/containers/json'));
    const filters = JSON.parse(new URL(list!.url, 'http://x').searchParams.get('filters')!) as {
      label: string[];
      status: string[];
    };
    expect(filters).toEqual({
      label: ['orch.managed=true', `orch.instance=${INSTANCE}`],
      status: ['running'],
    });
    // Without a restricted network, nothing is looked up.
    requests = [];
    await expect(provider.sandboxAt('10.89.0.8')).resolves.toBeNull();
    expect(requests).toEqual([]);
  });
});
