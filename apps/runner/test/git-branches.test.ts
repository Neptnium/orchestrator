// A worker session's branch, created when the workspace is ready: against a
// private HTTPS git host (test/git-host.ts) that only serves a clone with a
// token the runner obtained through the credential route.
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { attachCommand, expectCompleteLog, Harness, promptCommand, typesOf } from './helpers.js';
import { GitHost } from './git-host.js';
import { agentGit, issuingHandler, useGitHostEnv } from './git-support.js';

let host: GitHost;
let h: Harness;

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
  h.storage.credentialHandler = issuingHandler(host);
});

afterEach(async () => {
  await h.cleanup();
});

const BRANCH = 'ws/elf-run/root';

describe('the session branch', () => {
  it('clones a private repository with a helper credential and checks out the branch before session.ready', async () => {
    const repo = `acme/${randomUUID()}`;
    const head = await host.createRepo(repo);
    const sessionId = randomUUID();
    await h.startRunner();
    h.server.sendCommand(attachCommand(sessionId, { repoUrl: host.url(repo), branch: BRANCH }));
    await h.nth(sessionId, 'agent.models');

    expect(typesOf(h.storage, sessionId)).toEqual([
      'session.created',
      'workspace.cloning',
      'workspace.ready',
      'branch.created',
      'session.ready',
      'agent.models',
    ]);
    expect(h.storage.ofType(sessionId, 'branch.created')[0]!.payload).toEqual({
      branch: BRANCH,
      baseBranch: null,
      baseCommit: head,
    });
    const workdir = h.storage.ofType(sessionId, 'session.ready')[0]!.payload.workdir;
    expect((await agentGit(workdir, 'symbolic-ref', '--short', 'HEAD')).stdout.trim()).toBe(BRANCH);
    // A session with a branch asks `push` for every operation; the clone used it.
    expect(
      h.storage.credentialRequests.map(({ body, authorized }) => ({ ...body, authorized })),
    ).toEqual([
      {
        requestId: expect.any(String) as string,
        operation: 'push',
        repoUrl: host.url(repo),
        fresh: false,
        authorized: true,
      },
    ]);
    expect(host.attempts.filter((attempt) => attempt.outcome === 'ok').length).toBeGreaterThan(0);
    expectCompleteLog(h.storage, sessionId);
  });

  it('starts the branch from baseBranch when one is given', async () => {
    const repo = `acme/${randomUUID()}`;
    await host.createRepo(repo, { branches: ['release'] });
    const releaseHead = await host.head(repo, 'release');
    const sessionId = randomUUID();
    await h.startRunner();
    h.server.sendCommand(
      attachCommand(sessionId, { repoUrl: host.url(repo), branch: BRANCH, baseBranch: 'release' }),
    );
    const created = await h.nth(sessionId, 'branch.created');
    expect(created.payload).toEqual({
      branch: BRANCH,
      baseBranch: 'release',
      baseCommit: releaseHead,
    });
    const workdir = (await h.nth(sessionId, 'session.ready')).payload.workdir;
    expect((await agentGit(workdir, 'rev-parse', 'HEAD')).stdout.trim()).toBe(releaseHead);
  });

  it('takes the branch from the remote when it already exists there (a new sandbox)', async () => {
    const repo = `acme/${randomUUID()}`;
    await host.createRepo(repo, { branches: [BRANCH] });
    const remoteHead = await host.head(repo, BRANCH);
    const sessionId = randomUUID();
    await h.startRunner();
    h.server.sendCommand(attachCommand(sessionId, { repoUrl: host.url(repo), branch: BRANCH }));
    const created = await h.nth(sessionId, 'branch.created');
    expect(created.payload).toEqual({ branch: BRANCH, baseBranch: null, baseCommit: remoteHead });
    const workdir = (await h.nth(sessionId, 'session.ready')).payload.workdir;
    expect((await agentGit(workdir, 'symbolic-ref', '--short', 'HEAD')).stdout.trim()).toBe(BRANCH);
    expect((await agentGit(workdir, 'rev-parse', 'HEAD')).stdout.trim()).toBe(remoteHead);
  });

  it('does not create a branch without one in session.attach, and stays on the cloned branch', async () => {
    const repo = `acme/${randomUUID()}`;
    await host.createRepo(repo);
    const sessionId = randomUUID();
    await h.startRunner();
    h.server.sendCommand(attachCommand(sessionId, { repoUrl: host.url(repo) }));
    const ready = await h.nth(sessionId, 'session.ready');
    expect(h.storage.ofType(sessionId, 'branch.created')).toEqual([]);
    expect(
      (await agentGit(ready.payload.workdir, 'symbolic-ref', '--short', 'HEAD')).stdout.trim(),
    ).toBe('main');
    // Without a branch the session only reads.
    expect(h.storage.credentialRequests.map(({ body }) => body.operation)).toEqual(['fetch']);
  });

  it('writes branch.created once across a runner restart, and keeps the branch checked out', async () => {
    const repo = `acme/${randomUUID()}`;
    await host.createRepo(repo);
    const sessionId = randomUUID();
    const first = await h.startRunner();
    h.server.sendCommand(attachCommand(sessionId, { repoUrl: host.url(repo), branch: BRANCH }));
    await h.nth(sessionId, 'agent.models');
    await h.stopRunner(first);
    await h.startRunner();
    // The restarted session runs a turn once its driver is back.
    h.server.sendCommand(promptCommand(sessionId, 'after restart'));
    await h.nth(sessionId, 'permission.requested');
    expect(h.storage.ofType(sessionId, 'branch.created')).toHaveLength(1);
    const workdir = join(h.dataDir, 'workspace', repo.split('/')[1]!);
    expect((await agentGit(workdir, 'symbolic-ref', '--short', 'HEAD')).stdout.trim()).toBe(BRANCH);
    expectCompleteLog(h.storage, sessionId);
  });

  it('reports a branch it cannot create as a non-fatal error and starts the agent anyway', async () => {
    const repo = `acme/${randomUUID()}`;
    await host.createRepo(repo);
    const sessionId = randomUUID();
    await h.startRunner();
    h.server.sendCommand(
      attachCommand(sessionId, { repoUrl: host.url(repo), branch: BRANCH, baseBranch: 'missing' }),
    );
    await h.nth(sessionId, 'session.ready');
    expect(h.storage.ofType(sessionId, 'branch.created')).toEqual([]);
    expect(h.storage.ofType(sessionId, 'agent.error')[0]!.payload).toMatchObject({
      code: 'branch_failed',
      fatal: false,
      turnId: null,
    });
  });
});
