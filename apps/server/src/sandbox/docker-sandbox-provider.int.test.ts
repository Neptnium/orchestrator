/**
 * Integration tests of DockerSandboxProvider against a real Docker daemon, both
 * directly (unix socket) and through the pinned socket proxy with the
 * production allowlist.
 *
 * Every resource created here carries `orch.managed=test` (network, proxy
 * container) or the provider's labels with a per-run `orch.instance`, and is
 * removed in afterEach/afterAll by those labels only. Skipped when
 * `ORCH_SKIP_DOCKER_TESTS=1`.
 *
 * Environment overrides: `ORCH_TEST_DOCKER_HOST` (default
 * `unix:///var/run/docker.sock`), `ORCH_TEST_DOCKER_SOCKET_SOURCE` (host path
 * of the socket to mount into the proxy, default `/var/run/docker.sock`),
 * `ORCH_TEST_DOCKER_SOCKET_GID` (group that may use the socket, default: the
 * socket's group on Linux, 0 elsewhere — Docker Desktop's socket is root:root).
 */
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { statSync } from 'node:fs';
import Docker from 'dockerode';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { parseDockerHost } from './docker-host.js';
import {
  agentHomeVolumeName,
  DockerSandboxProvider,
  sandboxContainerName,
  sandboxVolumeName,
} from './docker-sandbox-provider.js';
import type { SandboxProvider, SandboxSpec, SandboxState } from './sandbox-provider.js';
import { SOCKET_PROXY_BASE_FLAGS, SOCKET_PROXY_IMAGE } from './socket-proxy-flags.js';

const SKIP = process.env.ORCH_SKIP_DOCKER_TESTS === '1';
const IMAGE = 'node:24.24.0-bookworm-slim';
const SANDBOX_IMAGE = process.env.ORCH_TEST_SANDBOX_IMAGE ?? 'orch-sandbox:local';
const TEST_LABEL = { 'orch.managed': 'test' };
const DOCKER_HOST = process.env.ORCH_TEST_DOCKER_HOST ?? 'unix:///var/run/docker.sock';
const SOCKET_SOURCE = process.env.ORCH_TEST_DOCKER_SOCKET_SOURCE ?? '/var/run/docker.sock';

const runId = randomUUID().slice(0, 8);
const instanceId = `test-${runId}`;
const networkName = `orch-test-net-${runId}`;
const proxyName = `orch-test-proxy-${runId}`;

const docker = new Docker(parseDockerHost(DOCKER_HOST));

const SLEEP = ['node', '-e', 'setInterval(() => {}, 1000)'];
const MiB = 1024 * 1024;

function spec(overrides: Partial<SandboxSpec> = {}): SandboxSpec {
  return {
    sandboxId: randomUUID(),
    image: IMAGE,
    env: { ORCH_TEST_TOKEN: 'not-a-real-secret-0123456789' },
    resources: { cpus: 0.5, memoryBytes: 256 * MiB, pidsLimit: 128 },
    command: SLEEP,
    ...overrides,
  };
}

async function waitForState(
  provider: SandboxProvider,
  sandboxId: string,
  predicate: (state: SandboxState) => boolean,
  timeoutMs = 60_000,
): Promise<SandboxState> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const state = await provider.inspect(sandboxId);
    if (predicate(state)) {
      return state;
    }
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for sandbox state, last: ${JSON.stringify(state)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

function statusOf(error: unknown): number | undefined {
  return (error as { statusCode?: number } | null)?.statusCode;
}

async function ensureImage(image: string): Promise<void> {
  try {
    await docker.getImage(image).inspect();
  } catch (error) {
    if (statusOf(error) !== 404) {
      throw error;
    }
    const stream = await docker.pull(image);
    await new Promise<void>((resolve, reject) => {
      const modem = docker.modem as {
        followProgress: (s: NodeJS.ReadableStream, done: (err: Error | null) => void) => void;
      };
      modem.followProgress(stream, (err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }
}

/** Removes every resource of this run, selected by its labels only. */
async function cleanupSandboxes(): Promise<void> {
  const containers = await docker.listContainers({
    all: true,
    filters: { label: [`orch.instance=${instanceId}`] },
  });
  for (const c of containers) {
    await docker
      .getContainer(c.Id)
      .remove({ force: true })
      .catch((error: unknown) => {
        if (statusOf(error) !== 404) throw error;
      });
  }
  const { Volumes } = await docker.listVolumes({
    filters: { label: [`orch.instance=${instanceId}`] },
  });
  for (const v of Volumes) {
    await docker
      .getVolume(v.Name)
      .remove()
      .catch((error: unknown) => {
        if (statusOf(error) !== 404) throw error;
      });
  }
}

/** Removes the proxy container and the network of this run (both labeled `orch.managed=test`). */
async function cleanupTestResources(): Promise<void> {
  const proxies = await docker.listContainers({
    all: true,
    filters: { label: ['orch.managed=test'], name: [proxyName] },
  });
  for (const c of proxies) {
    await docker.getContainer(c.Id).remove({ force: true });
  }
  const networks = await docker.listNetworks({
    filters: { label: ['orch.managed=test'], name: [networkName] },
  });
  for (const n of networks) {
    if (n.Name === networkName) {
      await docker.getNetwork(n.Id).remove();
    }
  }
}

async function volumeExists(name: string): Promise<boolean> {
  try {
    await docker.getVolume(name).inspect();
    return true;
  } catch (error) {
    if (statusOf(error) === 404) return false;
    throw error;
  }
}

describe.skipIf(SKIP)('DockerSandboxProvider (Docker)', () => {
  let provider: DockerSandboxProvider;

  beforeAll(async () => {
    await ensureImage(IMAGE);
    await docker.createNetwork({ Name: networkName, Labels: TEST_LABEL });
    provider = new DockerSandboxProvider({
      dockerHost: DOCKER_HOST,
      network: networkName,
      instanceId,
    });
  });

  afterEach(async () => {
    await cleanupSandboxes();
  });

  afterAll(async () => {
    await cleanupSandboxes();
    await cleanupTestResources();
  });

  // Full lifecycle; reused through the socket proxy below.
  async function lifecycle(p: DockerSandboxProvider): Promise<void> {
    const s = spec();
    const handle = await p.create(s);
    expect(handle).toEqual({
      sandboxId: s.sandboxId,
      providerRef: sandboxContainerName(s.sandboxId),
      volumeRef: sandboxVolumeName(s.sandboxId),
    });
    expect(await p.inspect(s.sandboxId)).toMatchObject({ status: 'created', startedAt: null });

    await p.start(s.sandboxId);
    const running = await p.inspect(s.sandboxId);
    expect(running).toMatchObject({
      status: 'running',
      exitCode: null,
      oomKilled: false,
      error: null,
      finishedAt: null,
    });
    expect(running.startedAt).not.toBeNull();

    const listed = await p.list();
    const mine = listed.find((l) => l.sandboxId === s.sandboxId);
    expect(mine).toMatchObject({ providerRef: handle.providerRef, state: { status: 'running' } });
    const info = await docker.getContainer(handle.providerRef).inspect();
    expect(info.Config.Labels).toMatchObject({
      'orch.managed': 'true',
      'orch.instance': instanceId,
      'orch.sandbox.id': s.sandboxId,
      'orch.role': 'sandbox',
    });
    const volume = await docker.getVolume(handle.volumeRef).inspect();
    expect(volume.Labels).toMatchObject({
      'orch.managed': 'true',
      'orch.instance': instanceId,
      'orch.sandbox.id': s.sandboxId,
      'orch.role': 'sandbox',
    });

    await p.stop(s.sandboxId, 5);
    const stopped = await p.inspect(s.sandboxId);
    expect(stopped.status).toBe('exited');
    expect(stopped.finishedAt).not.toBeNull();

    await p.remove(s.sandboxId, { removeVolume: true });
    expect(await p.inspect(s.sandboxId)).toEqual({
      status: 'missing',
      volumeMissing: true,
      exitCode: null,
      oomKilled: false,
      error: null,
      startedAt: null,
      finishedAt: null,
    });
    expect(await volumeExists(handle.volumeRef)).toBe(false);
    expect((await p.list()).some((l) => l.sandboxId === s.sandboxId)).toBe(false);
  }

  // An agent account's credential volume: created with its labels, mounted
  // at /agent-home, kept when the sandbox goes, removed only once unused.
  async function agentHomeLifecycle(p: DockerSandboxProvider): Promise<void> {
    const accountId = randomUUID();
    const name = agentHomeVolumeName(accountId);
    const s = spec({ agentHome: { accountId } });
    await p.create(s);
    const info = await docker.getContainer(sandboxContainerName(s.sandboxId)).inspect();
    expect(info.Mounts).toContainEqual(
      expect.objectContaining({ Type: 'volume', Name: name, Destination: '/agent-home' }),
    );
    expect((await docker.getVolume(name).inspect()).Labels).toMatchObject({
      'orch.managed': 'true',
      'orch.instance': instanceId,
      'orch.role': 'agent-home',
      'orch.agent-account.id': accountId,
    });
    // A second sandbox of the same account mounts the same volume.
    const second = spec({ agentHome: { accountId } });
    await p.create(second);
    // In use: Docker refuses, the caller tries again later.
    await expect(p.removeAgentHome(accountId)).rejects.toMatchObject({ statusCode: 409 });
    await p.remove(s.sandboxId, { removeVolume: true });
    await p.remove(second.sandboxId, { removeVolume: true });
    expect(await volumeExists(name)).toBe(true);
    await p.removeAgentHome(accountId);
    expect(await volumeExists(name)).toBe(false);
    await p.removeAgentHome(accountId);
  }

  it('runs the full lifecycle', async () => {
    await lifecycle(provider);
  });

  it("mounts an agent account's credential volume and removes it once unused", async () => {
    await agentHomeLifecycle(provider);
  });

  it("keeps the account's credential volume and its files when a sandbox mounting it goes with its own volume", async () => {
    const accountId = randomUUID();
    const name = agentHomeVolumeName(accountId);
    // A sign-in sandbox whose CLI wrote a (dummy) credential, then superseded.
    const writer = spec({
      agentHome: { accountId },
      command: [
        'node',
        '-e',
        "require('fs').writeFileSync('/agent-home/.credentials.json', 'dummy')",
      ],
    });
    await provider.create(writer);
    await provider.start(writer.sandboxId);
    expect(
      (await waitForState(provider, writer.sandboxId, (s) => s.status === 'exited')).exitCode,
    ).toBe(0);
    await provider.remove(writer.sandboxId, { removeVolume: true });
    expect(await volumeExists(sandboxVolumeName(writer.sandboxId))).toBe(false);
    expect(await volumeExists(name)).toBe(true);
    // The next sandbox of the account finds the credential.
    const reader = spec({
      agentHome: { accountId },
      command: [
        'node',
        '-e',
        "process.exit(require('fs').readFileSync('/agent-home/.credentials.json', 'utf8') === 'dummy' ? 0 : 3)",
      ],
    });
    await provider.create(reader);
    await provider.start(reader.sandboxId);
    expect(
      (await waitForState(provider, reader.sandboxId, (s) => s.status === 'exited')).exitCode,
    ).toBe(0);
    await provider.remove(reader.sandboxId, { removeVolume: true });
    await provider.removeAgentHome(accountId);
  });

  it('refuses to remove a credential volume it does not manage', async () => {
    const accountId = randomUUID();
    const name = agentHomeVolumeName(accountId);
    await docker.createVolume({ Name: name, Labels: TEST_LABEL });
    try {
      await expect(provider.removeAgentHome(accountId)).rejects.toMatchObject({ statusCode: 409 });
      await expect(provider.create(spec({ agentHome: { accountId } }))).rejects.toThrow(
        /not managed by this installation/,
      );
      expect(await volumeExists(name)).toBe(true);
    } finally {
      await docker.getVolume(name).remove();
    }
  });

  it('is idempotent: create, start, stop and remove twice', async () => {
    const s = spec();
    const first = await provider.create(s);
    const second = await provider.create(s);
    expect(second).toEqual(first);
    await provider.start(s.sandboxId);
    await provider.start(s.sandboxId);
    expect((await provider.inspect(s.sandboxId)).status).toBe('running');
    await provider.stop(s.sandboxId, 5);
    await provider.stop(s.sandboxId, 5);
    await provider.remove(s.sandboxId, { removeVolume: false });
    await provider.remove(s.sandboxId, { removeVolume: false });
    expect(await volumeExists(first.volumeRef)).toBe(true);
    await provider.remove(s.sandboxId, { removeVolume: true });
    await provider.remove(s.sandboxId, { removeVolume: true });
    expect(await volumeExists(first.volumeRef)).toBe(false);
    await provider.stop(s.sandboxId, 5);
    expect((await provider.inspect(s.sandboxId)).status).toBe('missing');
  });

  it('keeps the volume content when the container is removed and recreated', async () => {
    const s = spec({ command: ['sh', '-c', 'echo kept > /data/marker && sleep 3600'] });
    await provider.create(s);
    await provider.start(s.sandboxId);
    await provider.remove(s.sandboxId, { removeVolume: false });
    await provider.create({ ...s, command: ['sh', '-c', 'test "$(cat /data/marker)" = kept'] });
    await provider.start(s.sandboxId);
    const state = await waitForState(provider, s.sandboxId, (st) => st.status === 'exited');
    expect(state.exitCode).toBe(0);
  });

  it('starts from an empty workspace after a reset (container and volume removed, then created)', async () => {
    const s = spec({ command: ['sh', '-c', 'echo old > /data/marker && sleep 3600'] });
    await provider.create(s);
    await provider.start(s.sandboxId);
    // The reset sequence of SandboxesService.resetToCleanImage, then provisioning.
    await provider.remove(s.sandboxId, { removeVolume: true });
    await provider.create({ ...s, command: ['sh', '-c', 'test ! -e /data/marker'] });
    await provider.start(s.sandboxId);
    const state = await waitForState(provider, s.sandboxId, (st) => st.status === 'exited');
    expect(state.exitCode).toBe(0);
  });

  it('reports a non-zero exit', async () => {
    const s = spec({ command: ['node', '-e', 'process.exit(3)'] });
    await provider.create(s);
    await provider.start(s.sandboxId);
    const state = await waitForState(provider, s.sandboxId, (st) => st.status === 'exited');
    expect(state).toMatchObject({ status: 'exited', exitCode: 3, oomKilled: false, error: null });
    expect(state.finishedAt).not.toBeNull();
  });

  it('reports an OOM kill', async () => {
    const s = spec({
      resources: { cpus: 1, memoryBytes: 64 * MiB, pidsLimit: 64 },
      command: ['node', '-e', 'const a = []; for (;;) a.push(Buffer.alloc(16 * 1024 * 1024, 1));'],
    });
    await provider.create(s);
    await provider.start(s.sandboxId);
    const state = await waitForState(provider, s.sandboxId, (st) => st.status === 'exited');
    expect(state.oomKilled).toBe(true);
    expect(state.exitCode).toBe(137);
  });

  it('applies resource limits and the hardening settings', async () => {
    const s = spec({ resources: { cpus: 1.5, memoryBytes: 300 * MiB, pidsLimit: 77 } });
    const handle = await provider.create(s);
    const info = await docker.getContainer(handle.providerRef).inspect();
    const host = info.HostConfig;
    expect(host.Memory).toBe(300 * MiB);
    expect(host.MemorySwap).toBe(300 * MiB);
    expect(host.NanoCpus).toBe(1_500_000_000);
    expect(host.PidsLimit).toBe(77);
    expect((host as { Init?: boolean }).Init).toBe(true);
    expect(host.Privileged).toBe(false);
    expect(['', 'no']).toContain(host.RestartPolicy?.Name);
    expect(host.NetworkMode).toBe(networkName);
    expect(host.LogConfig).toEqual({
      Type: 'json-file',
      Config: { 'max-size': '10m', 'max-file': '3' },
    });
    expect(host.Binds ?? []).toEqual([]);
    const portBindings = (host.PortBindings ?? {}) as Record<string, unknown>;
    expect(Object.keys(portBindings)).toEqual([]);
    expect(info.Mounts).toHaveLength(1);
    expect(info.Mounts[0]).toMatchObject({
      Type: 'volume',
      Name: handle.volumeRef,
      Destination: '/data',
    });
    expect(info.Config.Env).toContain('ORCH_TEST_TOKEN=not-a-real-secret-0123456789');
    expect(info.Config.Cmd).toEqual(SLEEP);
    expect(info.Image).toBe((await docker.getImage(IMAGE).inspect()).Id);
  });

  it('runs hardened without sudo escalation or capabilities', async () => {
    const sandboxId = randomUUID();
    const handle = await provider.create({
      sandboxId,
      image: SANDBOX_IMAGE,
      profile: 'hardened',
      env: {
        ORCH_SANDBOX_ID: sandboxId,
        ORCH_RUNNER_TOKEN: 'synthetic-hardened-test-token',
        ORCH_SERVER_URL: 'ws://127.0.0.1:1',
      },
      resources: { cpus: 0.5, memoryBytes: 256 * MiB, pidsLimit: 128 },
    });
    try {
      await provider.start(sandboxId);
      const container = docker.getContainer(handle.providerRef);
      expect((await container.inspect()).Config.Labels).toMatchObject({ 'orch.managed': 'true' });
      // This is the test's direct daemon connection. The server and socket proxy cannot exec.
      const check = await container.exec({
        AttachStdout: true,
        Cmd: [
          'sh',
          '-ec',
          `command -v sudo
          if sudo -n true; then exit 1; fi
          test "$(awk '/^CapEff:/ {print $2}' /proc/self/status)" = 0000000000000000
          test "$(awk '/^CapBnd:/ {print $2}' /proc/self/status)" = 0000000000000000
          test "$(awk '/^NoNewPrivs:/ {print $2}' /proc/self/status)" = 1
          test "$(awk '/^Seccomp:/ {print $2}' /proc/self/status)" = 2
          test -w "$HOME"
          test -w /data`,
        ],
      });
      const output = await check.start({ hijack: true, stdin: false });
      const ended = once(output, 'end');
      output.resume();
      await ended;
      expect((await check.inspect()).ExitCode).toBe(0);
    } finally {
      await provider.remove(sandboxId, { removeVolume: true });
    }
  });

  it('refuses to touch a sandbox of another installation', async () => {
    const s = spec();
    await provider.create(s);
    const other = new DockerSandboxProvider({
      dockerHost: DOCKER_HOST,
      network: networkName,
      instanceId: `${instanceId}-other`,
    });
    await expect(other.inspect(s.sandboxId)).rejects.toThrow(/not managed by this installation/);
    await expect(other.remove(s.sandboxId, { removeVolume: true })).rejects.toThrow(/not managed/);
    await expect(other.create(s)).rejects.toThrow(/not managed/);
    expect(await other.list()).toEqual([]);
    expect((await provider.inspect(s.sandboxId)).status).toBe('created');
  });

  it('wraps Docker errors without leaking env values', async () => {
    const s = spec({ image: 'orch-sandbox:does-not-exist-test' });
    const error = (await provider.create(s).catch((e: unknown) => e)) as Error;
    expect(error.message).toMatch(new RegExp(`create failed for sandbox ${s.sandboxId}`));
    expect(error.message).not.toContain('not-a-real-secret-0123456789');
  });

  describe('through the socket proxy', () => {
    let proxied: DockerSandboxProvider;
    let proxyUrl: string;

    beforeAll(async () => {
      await ensureImage(SOCKET_PROXY_IMAGE);
      const gid =
        process.env.ORCH_TEST_DOCKER_SOCKET_GID ??
        (process.platform === 'linux' ? String(statSync(SOCKET_SOURCE).gid) : '0');
      const container = await docker.createContainer({
        name: proxyName,
        Image: SOCKET_PROXY_IMAGE,
        // Published on 127.0.0.1 only, so any client address may be allowed.
        Cmd: [...SOCKET_PROXY_BASE_FLAGS, '-allowfrom=0.0.0.0/0'],
        User: `65534:${gid}`,
        Labels: TEST_LABEL,
        ExposedPorts: { '2375/tcp': {} },
        HostConfig: {
          Mounts: [
            {
              Type: 'bind',
              Source: SOCKET_SOURCE,
              Target: '/var/run/docker.sock',
              ReadOnly: true,
            },
          ],
          PortBindings: { '2375/tcp': [{ HostIp: '127.0.0.1', HostPort: '' }] },
          ReadonlyRootfs: true,
          CapDrop: ['ALL'],
          SecurityOpt: ['no-new-privileges'],
          Memory: 64 * MiB,
          RestartPolicy: { Name: 'no' },
        },
      });
      await container.start();
      const info = await container.inspect();
      const port = info.NetworkSettings.Ports['2375/tcp']?.[0]?.HostPort;
      if (port === undefined) {
        throw new Error('socket proxy port not published');
      }
      proxyUrl = `http://127.0.0.1:${port}`;
      proxied = new DockerSandboxProvider({
        dockerHost: `tcp://127.0.0.1:${port}`,
        network: networkName,
        instanceId,
      });
      const deadline = Date.now() + 20_000;
      for (;;) {
        try {
          await proxied.ping();
          await proxied.checkPrerequisites('standard');
          break;
        } catch (error) {
          if (Date.now() > deadline) throw error;
          await new Promise((resolve) => setTimeout(resolve, 200));
        }
      }
    });

    it('runs the full lifecycle through the proxy', async () => {
      await lifecycle(proxied);
    });

    it('mounts and removes a credential volume through the proxy', async () => {
      await agentHomeLifecycle(proxied);
    });

    it('is idempotent through the proxy (304 and 404 pass the allowlist)', async () => {
      const s = spec();
      await proxied.create(s);
      await proxied.create(s);
      await proxied.start(s.sandboxId);
      await proxied.start(s.sandboxId);
      await proxied.stop(s.sandboxId, 2);
      await proxied.stop(s.sandboxId, 2);
      await proxied.remove(s.sandboxId, { removeVolume: true });
      await proxied.remove(s.sandboxId, { removeVolume: true });
      expect((await proxied.inspect(s.sandboxId)).status).toBe('missing');
    });

    it('resizes a running sandbox through the socket proxy without replacing it', async () => {
      const s = spec();
      const handle = await proxied.create(s);
      await proxied.start(s.sandboxId);
      const container = docker.getContainer(handle.providerRef);
      const before = await container.inspect();
      await expect(
        proxied.resize(s.sandboxId, { cpus: 0.75, memoryBytes: 128 * MiB }),
      ).resolves.toBe('applied');
      const after = await container.inspect();
      expect(after.Id).toBe(before.Id);
      expect(after.State.Running).toBe(true);
      expect(after.HostConfig).toMatchObject({
        NanoCpus: 750_000_000,
        Memory: 128 * MiB,
        MemorySwap: 128 * MiB,
      });
    });

    it('refuses exec, attach and every other endpoint outside the allowlist', async () => {
      const s = spec();
      const handle = await proxied.create(s);
      await proxied.start(s.sandboxId);
      const proxyDocker = new Docker(parseDockerHost(proxyUrl.replace('http:', 'tcp:')));

      // Exec create, the way a compromised server would try it with dockerode.
      const execError = await proxyDocker
        .getContainer(handle.providerRef)
        .exec({ Cmd: ['id'], AttachStdout: true })
        .catch((e: unknown) => e);
      expect(statusOf(execError)).toBe(403);
      // The container really exists and is running: the refusal is the proxy's.
      expect((await docker.getContainer(handle.providerRef).inspect()).ExecIDs ?? []).toEqual([]);

      const denied: Array<[string, string]> = [
        ['POST', `/containers/${handle.providerRef}/exec`],
        ['POST', `/v1.47/containers/${handle.providerRef}/exec`],
        ['POST', '/exec/0123456789abcdef/start'],
        ['POST', '/exec/0123456789abcdef/resize'],
        ['GET', '/exec/0123456789abcdef/json'],
        ['POST', `/containers/${handle.providerRef}/attach?stream=1&stdout=1`],
        ['GET', `/containers/${handle.providerRef}/attach/ws`],
        ['GET', `/containers/${handle.providerRef}/logs?stdout=1`],
        ['GET', `/containers/${handle.providerRef}/archive?path=/data`],
        ['PUT', `/containers/${handle.providerRef}/archive?path=/data`],
        ['POST', `/containers/${handle.providerRef}/kill`],
        ['POST', `/containers/${proxyName}/update`],
        ['POST', `/containers/${handle.providerRef}/../${handle.providerRef}/exec`],
        ['GET', `/containers/${proxyName}/json`],
        ['DELETE', `/containers/${proxyName}`],
        ['POST', `/containers/${proxyName}/stop`],
        ['DELETE', `/volumes/some-other-volume`],
        ['POST', '/images/load'],
        ['DELETE', '/images/some-image'],
        ['GET', '/images/some-image/get'],
        ['GET', '/networks'],
        ['POST', '/networks/create'],
        ['GET', '/events'],
        ['POST', '/info'],
        ['POST', '/containers/prune'],
        ['POST', '/volumes/prune'],
        ['POST', '/session'],
        ['GET', '/secrets'],
      ];
      for (const [method, path] of denied) {
        const response = await fetch(`${proxyUrl}${path}`, {
          method,
          headers: { 'content-type': 'application/json' },
          body: method === 'GET' ? undefined : '{}',
          redirect: 'manual',
        });
        await response.body?.cancel();
        expect([403, 405], `${method} ${path} -> ${response.status}`).toContain(response.status);
      }

      // The sandbox is untouched by the attempts above.
      expect((await proxied.inspect(s.sandboxId)).status).toBe('running');
      await proxied.remove(s.sandboxId, { removeVolume: true });
    });

    it('refuses a container create that asks for a host bind mount', async () => {
      const proxyDocker = new Docker(parseDockerHost(proxyUrl.replace('http:', 'tcp:')));
      const name = sandboxContainerName(randomUUID());
      const legacyBind = await proxyDocker
        .createContainer({
          name,
          Image: IMAGE,
          Labels: { 'orch.managed': 'true', 'orch.instance': instanceId },
          HostConfig: { Binds: ['/:/host:ro'] },
        })
        .catch((e: unknown) => e);
      expect(statusOf(legacyBind)).toBe(403);
      const mountBind = await proxyDocker
        .createContainer({
          name,
          Image: IMAGE,
          Labels: { 'orch.managed': 'true', 'orch.instance': instanceId },
          HostConfig: { Mounts: [{ Type: 'bind', Source: '/etc', Target: '/host-etc' }] },
        })
        .catch((e: unknown) => e);
      expect(statusOf(mountBind)).toBe(403);
      const listed = await docker.listContainers({ all: true, filters: { name: [name] } });
      expect(listed).toEqual([]);
    });

    it('documents the known risk: a privileged create still passes the proxy', async () => {
      // Created but never started, labeled with this run's instance so the
      // cleanup removes it. If this starts failing, the proxy began inspecting
      // create bodies: update docs/docker.md, "Remaining risk".
      const proxyDocker = new Docker(parseDockerHost(proxyUrl.replace('http:', 'tcp:')));
      const container = await proxyDocker.createContainer({
        name: sandboxContainerName(randomUUID()),
        Image: IMAGE,
        Labels: { 'orch.managed': 'true', 'orch.instance': instanceId },
        HostConfig: { Privileged: true },
      });
      const info = await docker.getContainer(container.id).inspect();
      expect(info.HostConfig.Privileged).toBe(true);
      await docker.getContainer(container.id).remove({ force: true });
    });
  });
});
