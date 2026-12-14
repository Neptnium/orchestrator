// Git credentials through the runner: git asks the credential helper the
// runner configured, the helper asks the runner over its tool socket, the
// runner asks the (fake) server's credential route, and the private HTTPS
// git host (test/git-host.ts) accepts only the token it issued. Every git
// command here is a real git process; nothing goes to a real network.
import { randomUUID } from 'node:crypto';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createLogger } from '../src/log.js';
import * as gitRepository from '../src/git/repository.js';
import { secrets } from '../src/secrets.js';
import type { ToolResponse } from '../src/tools/tool-protocol.js';
import type { Runner } from '../src/runner.js';
import { attachCommand, Harness, permissionCommand, promptCommand } from './helpers.js';
import { GitHost } from './git-host.js';
import { agentGit, filesContaining, issuingHandler, repoOf, useGitHostEnv } from './git-support.js';

let host: GitHost;
let h: Harness;
let issued: string[];

beforeAll(async () => {
  host = await GitHost.start();
  useGitHostEnv(host);
});

afterAll(async () => {
  vi.unstubAllEnvs();
  await host.close();
});

beforeEach(async () => {
  h = await Harness.create();
  issued = [];
  h.storage.credentialHandler = issuingHandler(host, { issued });
});

afterEach(async () => {
  host.redirectWithoutDotGit = false;
  await h.cleanup();
});

const BRANCH = 'ws/elf-run/root';

// Attaches a worker session on a new private repository; returns its workdir.
async function attachWorker(
  options: { branch?: string | null; log?: string[]; withoutDotGit?: boolean } = {},
): Promise<{ sessionId: string; repo: string; workdir: string; runner: Runner }> {
  const repo = `acme/${randomUUID()}`;
  await host.createRepo(repo);
  const sessionId = randomUUID();
  const runner = await h.startRunner(
    options.log ? { log: createLogger('debug', (line) => options.log?.push(line)) } : {},
  );
  const branch = options.branch === undefined ? BRANCH : options.branch;
  const repoUrl = options.withoutDotGit ? host.url(repo).replace(/\.git$/, '') : host.url(repo);
  h.server.sendCommand(
    attachCommand(sessionId, {
      repoUrl,
      ...(branch === null ? {} : { branch }),
    }),
  );
  const ready = await h.nth(sessionId, 'session.ready');
  return { sessionId, repo, workdir: ready.payload.workdir, runner };
}

async function commit(workdir: string, file = 'change.txt'): Promise<void> {
  await agentGit(workdir, 'commit', '--quiet', '--allow-empty', '-m', `Change ${file}`);
}

// Sends one raw request to the runner's tool socket, as the tools do.
function askRunner(request: object): Promise<ToolResponse> {
  return new Promise((resolve, reject) => {
    const socket = connect(join(h.dataDir, 'runner', 'tools.sock'));
    const chunks: Buffer[] = [];
    socket.on('connect', () => socket.write(`${JSON.stringify(request)}\n`));
    socket.on('data', (chunk: Buffer) => chunks.push(chunk));
    socket.on('error', reject);
    socket.on('end', () => {
      resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as ToolResponse);
    });
  });
}

function credentialGet(sessionId: string, input: string): Promise<ToolResponse> {
  return askRunner({ v: 1, tool: 'git-credential', sessionId, action: 'get', input });
}

describe('git credentials', () => {
  it('keeps the driver available after a secondary setup failure and retries its branch', async () => {
    const repositories = await Promise.all(
      ['front', 'back'].map(async (folderName, index) => {
        const fullName = `acme/${randomUUID()}`;
        await host.createRepo(fullName);
        return {
          id: randomUUID(),
          connectionId: randomUUID(),
          fullName,
          folderName,
          repoUrl: host.url(fullName),
          primary: index === 0,
          defaultBranch: 'main',
          defaultBranchAuto: true,
        };
      }),
    );
    const sessionId = randomUUID();
    const runner = await h.startRunner();
    const configure = gitRepository.configureRepository;
    let fail = true;
    const spy = vi
      .spyOn(gitRepository, 'configureRepository')
      .mockImplementation(async (dir, options) => {
        if (fail && dir === join(h.dataDir, 'workspace', 'back'))
          throw new Error('test checkout setup failed');
        await configure(dir, options);
      });
    try {
      h.server.sendCommand({
        ...attachCommand(sessionId, { repoUrl: repositories[0]!.repoUrl, branch: BRANCH }),
        repositories,
      });
      const error = await h.nth(sessionId, 'agent.error');
      expect(error.payload).toMatchObject({ fatal: false, code: 'git_setup_failed' });
      const ready = await h.nth(sessionId, 'session.ready');
      const back = join(ready.payload.workdir, 'back');
      expect((await agentGit(back, 'branch', '--show-current')).stdout.trim()).toBe('main');
      await h.stopRunner(runner);
      fail = false;
      const restarted = await h.startRunner();
      h.server.sendCommand(promptCommand(sessionId));
      const request = await h.nth(sessionId, 'permission.requested');
      h.server.sendCommand(permissionCommand(sessionId, request.payload.requestId, 'deny'));
      expect((await h.nth(sessionId, 'turn.completed')).payload.stopReason).toBe('end_turn');
      expect((await agentGit(back, 'branch', '--show-current')).stdout.trim()).toBe(BRANCH);

      await h.stopRunner(restarted);
      await rename(back, `${back}-renamed`);
      await h.startRunner();
      h.server.sendCommand(promptCommand(sessionId));
      const next = await h.nth(sessionId, 'permission.requested', 2);
      h.server.sendCommand(permissionCommand(sessionId, next.payload.requestId, 'deny'));
      expect((await h.nth(sessionId, 'turn.completed', 2)).payload.stopReason).toBe('end_turn');
      expect((await h.nth(sessionId, 'agent.error', 2)).payload).toMatchObject({
        fatal: false,
        code: 'git_setup_failed',
      });
    } finally {
      spy.mockRestore();
    }
  });

  it('continues a secondary from the source branch when present and its default otherwise', async () => {
    const sourceBranch = 'ws/source/root';
    const repositories = await Promise.all(
      ['front', 'back', 'docs'].map(async (folderName, index) => {
        const fullName = `acme/${randomUUID()}`;
        await host.createRepo(fullName, {
          branches: index < 2 ? ['release', sourceBranch] : ['release'],
        });
        return {
          id: randomUUID(),
          connectionId: randomUUID(),
          fullName,
          folderName,
          repoUrl: host.url(fullName),
          primary: index === 0,
          defaultBranch: 'release',
          defaultBranchAuto: false,
        };
      }),
    );
    const sessionId = randomUUID();
    await h.startRunner();
    h.server.sendCommand({
      ...attachCommand(sessionId, {
        repoUrl: repositories[0]!.repoUrl,
        branch: BRANCH,
        baseBranch: sourceBranch,
      }),
      repositories,
      requireBranch: true,
    });
    const ready = await h.nth(sessionId, 'session.ready');
    const workdir = ready.payload.workdir;
    expect(await readFile(join(workdir, 'front', 'branch.txt'), 'utf8')).toBe(`${sourceBranch}\n`);
    expect(await readFile(join(workdir, 'back', 'branch.txt'), 'utf8')).toBe(`${sourceBranch}\n`);
    expect(await readFile(join(workdir, 'docs', 'branch.txt'), 'utf8')).toBe('release\n');
    for (const { folderName } of repositories) {
      expect(
        (await agentGit(join(workdir, folderName), 'branch', '--show-current')).stdout.trim(),
      ).toBe(BRANCH);
    }
  });

  it('separates credentials and branches for two repositories and recovers both checkouts', async () => {
    const repositories = await Promise.all(
      ['front', 'back'].map(async (folderName, index) => {
        const fullName = `acme/${randomUUID()}`;
        await host.createRepo(fullName, { branches: ['release'] });
        return {
          id: randomUUID(),
          connectionId: randomUUID(),
          folderName,
          fullName,
          repoUrl: host.url(fullName),
          primary: index === 0,
          defaultBranch: 'release',
          defaultBranchAuto: false,
        };
      }),
    );
    const [front, back] = repositories;
    const sessionId = randomUUID();
    const runner = await h.startRunner();
    h.server.sendCommand({
      ...attachCommand(sessionId, { repoUrl: front!.repoUrl, branch: BRANCH }),
      repositories,
    });
    const {
      payload: { workdir },
    } = await h.nth(sessionId, 'session.ready');
    expect(workdir).toBe(join(h.dataDir, 'workspace'));
    expect(h.storage.credentialRequests.map(({ body }) => body.repositoryId)).toEqual(
      repositories.map(({ id }) => id),
    );
    for (const repository of repositories) {
      const dir = join(workdir, repository.folderName);
      expect(await readFile(join(dir, 'branch.txt'), 'utf8')).toBe('release\n');
      expect((await agentGit(dir, 'branch', '--show-current')).stdout.trim()).toBe(BRANCH);
      await commit(dir);
      expect((await agentGit(dir, 'push', '--quiet')).code).toBe(0);
      expect(await host.hasBranch(repository.fullName, BRANCH)).toBe(true);
    }
    await writeFile(join(workdir, 'back', 'local-edit.txt'), 'Keep on restart');
    await h.stopRunner(runner);
    await h.startRunner();
    for (const repository of repositories) {
      expect((await agentGit(join(workdir, repository.folderName), 'fetch', '--quiet')).code).toBe(
        0,
      );
    }
    expect(await readFile(join(workdir, 'back', 'local-edit.txt'), 'utf8')).toBe('Keep on restart');
    expect(h.storage.credentialRequests.map(({ body }) => body.repositoryId)).toEqual(
      [...repositories, ...repositories].map(({ id }) => id),
    );
    expect(
      (
        await askRunner({
          v: 1,
          tool: 'git-credential',
          sessionId,
          action: 'get',
          repositoryId: back!.id,
          input: `protocol=https\nhost=${new URL(front!.repoUrl).host}\npath=${front!.fullName}.git\n`,
        })
      ).stdout,
    ).toBe('');

    const shared = randomUUID();
    h.server.sendCommand({
      ...attachCommand(shared, { repoUrl: front!.repoUrl, branch: 'ws/shared/root' }),
      repositories,
      sharedWorkspace: true,
    });
    const ready = await h.nth(shared, 'session.ready');
    for (const { folderName } of repositories) {
      const linked = join(ready.payload.workdir, folderName);
      expect(await readFile(join(linked, 'branch.txt'), 'utf8')).toBe('release\n');
      expect((await agentGit(linked, 'branch', '--show-current')).stdout.trim()).toBe(
        'ws/shared/root',
      );
    }
  });

  it('uses the helper across a same-host redirect to the repository URL with .git', async () => {
    host.redirectWithoutDotGit = true;
    const { workdir, repo, sessionId } = await attachWorker({ withoutDotGit: true });
    expect(h.storage.credentialRequests.map(({ body }) => body.repoUrl)).toContain(host.url(repo));
    expect(h.storage.ofType(sessionId, 'agent.error')).toEqual([]);
    await commit(workdir);
    expect(await agentGit(workdir, 'push', '--quiet')).toMatchObject({ code: 0 });
    expect(await host.hasBranch(repo, BRANCH)).toBe(true);
  });

  it('pushes with the helper credential and reuses it while it stays valid', async () => {
    const { workdir, repo } = await attachWorker();
    await commit(workdir);
    const push = await agentGit(workdir, 'push', '--quiet');
    expect(push).toMatchObject({ code: 0 });
    expect(await host.hasBranch(repo, BRANCH)).toBe(true);
    await commit(workdir, 'second');
    expect(await agentGit(workdir, 'push', '--quiet')).toMatchObject({ code: 0 });
    // One request at the clone; the pushes reused it.
    expect(h.storage.credentialRequests).toHaveLength(1);
    const presented = host.attempts.flatMap(({ repo: requestedRepo, token }) =>
      requestedRepo === repo && token !== null ? [token] : [],
    );
    expect(new Set(presented)).toEqual(new Set(issued));
    // Registered for redaction the moment it arrived.
    expect(secrets.redact(`token ${issued[0]!}`)).toBe('token [redacted]');
  });

  it('drops a token the host rejects, asks a fresh one, and never presents the rejected one again', async () => {
    const { workdir } = await attachWorker();
    const [first] = issued;
    host.revoke(first!);
    await commit(workdir);
    // Git gets the held token, the host refuses it, git erases it: this push fails.
    const failed = await agentGit(workdir, 'push', '--quiet');
    expect(failed.code).not.toBe(0);
    // The next one asks a fresh credential and succeeds.
    expect(await agentGit(workdir, 'push', '--quiet')).toMatchObject({ code: 0 });
    expect(h.storage.credentialRequests.map(({ body }) => body.fresh)).toEqual([false, true]);
    const used = host.tokensUsed();
    expect(used.lastIndexOf(first!)).toBeLessThan(used.indexOf(issued[1]!));
    expect(used.at(-1)).toBe(issued[1]);
  });

  it('never hands git a token it erased, even when the server answers it again', async () => {
    const { workdir } = await attachWorker();
    const [first] = issued;
    host.revoke(first!);
    // A server that keeps answering the same (rejected) token.
    h.storage.credentialHandler = (_sessionId, body) => ({
      status: 200,
      body: {
        requestId: body.requestId,
        username: 'x-access-token',
        token: first,
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      },
    });
    await commit(workdir);
    expect((await agentGit(workdir, 'push', '--quiet')).code).not.toBe(0);
    const presented = host.tokensUsed().filter((token) => token === first).length;
    expect((await agentGit(workdir, 'push', '--quiet')).code).not.toBe(0);
    // The second push asked the server (fresh) but presented nothing.
    expect(h.storage.credentialRequests.at(-1)?.body.fresh).toBe(true);
    expect(host.tokensUsed().filter((token) => token === first)).toHaveLength(presented);
  });

  it('never hands git a credential that expires within the minimum validity', async () => {
    const { workdir, sessionId, runner } = await attachWorker();
    // From now on the server answers tokens valid for 30 s only.
    h.storage.credentialHandler = issuingHandler(host, { ttlMs: 30_000, issued });
    // A new runner process holds nothing: the next push asks the server.
    await h.stopRunner(runner);
    await h.startRunner();
    await commit(workdir);
    const before = host.tokensUsed().length;
    expect((await agentGit(workdir, 'push', '--quiet')).code).not.toBe(0);
    expect(host.tokensUsed()).toHaveLength(before);
    expect(h.storage.credentialRequests.at(-1)?.sessionId).toBe(sessionId);
  });

  it('answers nothing for another repository, host, protocol, or without a path, and asks the server nothing', async () => {
    const { sessionId, workdir } = await attachWorker();
    const requests = h.storage.credentialRequests.length;
    for (const input of [
      `protocol=https\nhost=git.test:${String(host.port)}\npath=acme/other.git\n\n`,
      `protocol=https\nhost=elsewhere.test\npath=${repoOf(host.url('acme/x'))}.git\n\n`,
      `protocol=http\nhost=git.test:${String(host.port)}\npath=acme/other.git\n\n`,
      `protocol=https\nhost=git.test:${String(host.port)}\n\n`,
    ]) {
      expect(await credentialGet(sessionId, input)).toEqual({
        exitCode: 0,
        stdout: '',
        stderr: '',
      });
    }
    expect(h.storage.credentialRequests).toHaveLength(requests);
    // Git itself does not ask the helper about another remote of the same host.
    await host.createRepo('acme/other');
    await commit(workdir);
    const pushed = await agentGit(
      workdir,
      'push',
      '--quiet',
      host.url('acme/other'),
      'HEAD:refs/heads/x',
    );
    expect(pushed.code).not.toBe(0);
    expect(h.storage.credentialRequests).toHaveLength(requests);
    expect(host.attempts.filter((a) => a.repo === 'acme/other' && a.token !== null)).toEqual([]);
  });

  it('gives git nothing when the session detaches while its credential request is in flight', async () => {
    const { sessionId, runner, repo } = await attachWorker();
    // A new process holds no credential, so the next get asks the server.
    await h.stopRunner(runner);
    await h.startRunner();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const issue = issuingHandler(host, { issued });
    h.storage.credentialHandler = async (id, body) => {
      await held;
      return issue(id, body);
    };
    const requests = h.storage.credentialRequests.length;
    const answer = credentialGet(
      sessionId,
      `protocol=https\nhost=git.test:${String(host.port)}\npath=${repo}.git\n\n`,
    );
    await vi.waitFor(() => {
      expect(h.storage.credentialRequests.length).toBe(requests + 1);
    });
    h.server.sendCommand({
      kind: 'session.detach',
      commandId: randomUUID(),
      sessionId,
      reason: 'stop',
    });
    await h.nth(sessionId, 'session.detached');
    release();
    expect(await answer).toEqual({ exitCode: 0, stdout: '', stderr: '' });
  });

  it('answers nothing for a session it does not run', async () => {
    await attachWorker();
    const input = `protocol=https\nhost=git.test:${String(host.port)}\npath=acme/x.git\n\n`;
    expect(await credentialGet(randomUUID(), input)).toEqual({
      exitCode: 0,
      stdout: '',
      stderr: '',
    });
  });

  it('writes no credential to disk, to the git configuration, to an event or to a log line', async () => {
    const log: string[] = [];
    const { workdir, repo, sessionId } = await attachWorker({ log });
    await commit(workdir);
    expect(await agentGit(workdir, 'push', '--quiet')).toMatchObject({ code: 0 });
    expect(issued.length).toBeGreaterThan(0);
    // The volume: workspace (.git included), session buffers, tool files.
    expect(await filesContaining(h.dataDir, issued)).toEqual([]);
    const [config, worktreeConfig] = await Promise.all(
      ['config', 'config.worktree'].map((name) => readFile(join(workdir, '.git', name), 'utf8')),
    );
    expect(worktreeConfig).toContain('git-credential');
    expect([config, worktreeConfig].join('\n')).not.toMatch(/x-access-token|password/);
    expect((await agentGit(workdir, 'remote', 'get-url', 'origin')).stdout.trim()).toBe(
      host.url(repo),
    );
    expect(log.length).toBeGreaterThan(0);
    expect(log.filter((line) => issued.some((token) => line.includes(token)))).toEqual([]);
    const events = JSON.stringify(h.storage.list(sessionId));
    expect(issued.filter((token) => events.includes(token))).toEqual([]);
  });

  it('asks again after a runner restart: credentials live in memory only', async () => {
    const { workdir, runner } = await attachWorker();
    await h.stopRunner(runner);
    await h.startRunner();
    await commit(workdir);
    const pushed = await agentGit(workdir, 'push', '--quiet');
    expect(pushed.stderr).toBe('');
    expect(pushed).toMatchObject({ code: 0 });
    expect(h.storage.credentialRequests).toHaveLength(2);
  });

  it.each([
    ['grant_missing', 'this organization has no repository grant'],
    ['github_app_not_installed', 'the GitHub App is not installed on this repository'],
    ['connection_missing', 'no source-control connection serves this repository'],
  ])(
    'explains %s without using the server’s message or reporting readiness',
    async (reason, hint) => {
      const unsafe = `fake-private-detail-${randomUUID()}`;
      h.storage.credentialHandler = (_sessionId, body) => ({
        status: 501,
        body: {
          statusCode: 501,
          error: 'unavailable',
          code: 'not_configured',
          reason,
          requestId: body.requestId,
          message: unsafe,
        },
      });
      const repo = `acme/${randomUUID()}`;
      await host.createRepo(repo);
      const sessionId = randomUUID();
      const logs: string[] = [];
      await h.startRunner({ log: createLogger('debug', (line) => logs.push(line)) });
      h.server.sendCommand(attachCommand(sessionId, { repoUrl: host.url(repo), branch: BRANCH }));
      const { payload } = await h.nth(sessionId, 'agent.error');
      expect(payload).toMatchObject({ code: 'clone_failed', fatal: true });
      expect(payload.message).toContain(repo);
      expect(payload.message).toContain(hint);
      expect(payload.message).toContain('terminal prompts disabled');
      expect(payload.message).not.toContain(unsafe);
      expect(logs.join('\n')).not.toContain(unsafe);
      expect(h.storage.ofType(sessionId, 'workspace.ready')).toEqual([]);
      expect(h.storage.ofType(sessionId, 'session.ready')).toEqual([]);
    },
  );

  it('still clones public repositories without a credential route (an older server)', async () => {
    h.storage.credentialHandler = null;
    const repo = `acme/${randomUUID()}`;
    await host.createRepo(repo);
    const sessionId = randomUUID();
    await h.startRunner();
    h.server.sendCommand(attachCommand(sessionId, { repoUrl: host.url(repo), branch: BRANCH }));
    const failure = await h.nth(sessionId, 'agent.error');
    expect(failure.payload).toMatchObject({
      code: 'clone_failed',
      fatal: true,
    });
    expect(failure.payload.message).toContain('organization repository grant');
    expect(failure.payload.message).toContain('terminal prompts disabled');
    expect(h.storage.ofType(sessionId, 'workspace.ready')).toEqual([]);
    expect(h.storage.ofType(sessionId, 'branch.created')).toEqual([]);
    // A public repository still clones without a credential, as before.
    const publicRepo = `acme/${randomUUID()}`;
    await host.createRepo(publicRepo, { public: true });
    const other = randomUUID();
    h.server.sendCommand(attachCommand(other, { repoUrl: host.url(publicRepo), branch: BRANCH }));
    await h.nth(other, 'branch.created');
    expect(h.storage.credentialRequests).toEqual([]);
  });
});
