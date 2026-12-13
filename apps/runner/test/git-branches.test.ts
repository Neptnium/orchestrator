// A worker session's branch, created when the workspace is ready: against a
// private HTTPS git host (test/git-host.ts) that only serves a clone with a
// token the runner obtained through the credential route.
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  attachCommand,
  expectCompleteLog,
  Harness,
  permissionCommand,
  promptCommand,
  typesOf,
} from './helpers.js';
import { SessionStore, sessionsRoot } from '../src/store/session-store.js';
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
  vi.restoreAllMocks();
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

  it('requires the pushed source branch when attaching a continuation', async () => {
    const repo = `acme/${randomUUID()}`;
    await host.createRepo(repo);
    const sessionId = randomUUID();
    await h.startRunner();
    h.server.sendCommand({
      ...attachCommand(sessionId, {
        repoUrl: host.url(repo),
        branch: BRANCH,
        baseBranch: 'not-pushed',
      }),
      requireBranch: true,
    });
    const failed = await h.nth(sessionId, 'agent.error', 2);
    expect(failed.payload).toMatchObject({ fatal: true, code: 'continuation_branch_failed' });
    expect(h.storage.ofType(sessionId, 'session.ready')).toEqual([]);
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

  it('takes the remote head as the push baseline: no push without a move, and a later forced push is seen as one', async () => {
    const repo = `acme/${randomUUID()}`;
    await host.createRepo(repo, { branches: [BRANCH] });
    const remoteHead = await host.head(repo, BRANCH);
    const sessionId = randomUUID();
    await h.startRunner();
    h.server.sendCommand(attachCommand(sessionId, { repoUrl: host.url(repo), branch: BRANCH }));
    const workdir = (await h.nth(sessionId, 'session.ready')).payload.workdir;
    // A turn (its end checks for pushes) while the remote branch did not move.
    await runDeniedTurn(sessionId, 1);
    expect(h.storage.ofType(sessionId, 'branch.pushed')).toEqual([]);
    // The agent rewrites the remote's commit and force-pushes.
    await agentGit(workdir, 'commit', '--quiet', '--amend', '-m', 'Reworded');
    expect(await agentGit(workdir, 'push', '--quiet', '--force')).toMatchObject({ code: 0 });
    const rewritten = await host.head(repo, BRANCH);
    await runDeniedTurn(sessionId, 2);
    expect(h.storage.ofType(sessionId, 'branch.pushed').map((event) => event.payload)).toEqual([
      {
        branch: BRANCH,
        headCommit: rewritten,
        previousCommit: remoteHead,
        forced: true,
        commitCount: 1,
        commits: [
          {
            sha: rewritten,
            subject: 'Reworded',
            authoredAt: expect.any(String) as string,
            replaces: remoteHead,
          },
        ],
      },
    ]);
  });

  it('keeps the remote baseline when the runner stops between the checkout and saving it', async () => {
    const repo = `acme/${randomUUID()}`;
    await host.createRepo(repo, { branches: [BRANCH] });
    const remoteHead = await host.head(repo, BRANCH);
    // The first state write that carries the baseline fails: the session's
    // runtime stops there and is reloaded from disk, like after a crash.
    // eslint-disable-next-line @typescript-eslint/unbound-method -- called with the store as `this`
    const save = SessionStore.prototype.save;
    let failed = false;
    vi.spyOn(SessionStore.prototype, 'save').mockImplementation(function (this: SessionStore) {
      if (!failed && this.state.pushBaseline !== undefined) {
        failed = true;
        return Promise.reject(new Error('synthetic crash'));
      }
      return save.call(this);
    });
    const sessionId = randomUUID();
    await h.startRunner();
    h.server.sendCommand(attachCommand(sessionId, { repoUrl: host.url(repo), branch: BRANCH }));
    const created = await h.nth(sessionId, 'branch.created');
    expect(failed).toBe(true);
    expect(created.payload).toEqual({ branch: BRANCH, baseBranch: null, baseCommit: remoteHead });
    await h.nth(sessionId, 'session.ready');
    await runDeniedTurn(sessionId, 1);
    expect(h.storage.ofType(sessionId, 'branch.pushed')).toEqual([]);
  });

  it('retries the branch set-up after a restart when it failed at attach', async () => {
    const repo = `acme/${randomUUID()}`;
    await host.createRepo(repo);
    const sessionId = randomUUID();
    const first = await h.startRunner();
    h.server.sendCommand(
      attachCommand(sessionId, { repoUrl: host.url(repo), branch: BRANCH, baseBranch: 'release' }),
    );
    await h.nth(sessionId, 'agent.models');
    expect(h.storage.ofType(sessionId, 'agent.error')[0]!.payload.code).toBe('branch_failed');
    await h.stopRunner(first);
    // The base branch is there now (the failure was transient).
    const releaseHead = await host.addBranch(repo, 'release');
    await h.startRunner();
    const created = await h.nth(sessionId, 'branch.created');
    expect(created.payload).toEqual({
      branch: BRANCH,
      baseBranch: 'release',
      baseCommit: releaseHead,
    });
    const workdir = join(h.dataDir, 'workspace', repo.split('/')[1]!);
    expect((await agentGit(workdir, 'symbolic-ref', '--short', 'HEAD')).stdout.trim()).toBe(BRANCH);
    // Push detection works from there.
    await agentGit(workdir, 'commit', '--quiet', '--allow-empty', '-m', 'Work');
    expect(await agentGit(workdir, 'push', '--quiet')).toMatchObject({ code: 0 });
    await runDeniedTurn(sessionId, 1);
    expect(h.storage.ofType(sessionId, 'branch.pushed')[0]?.payload).toMatchObject({
      previousCommit: null,
      commitCount: 1,
    });
  });

  it('clones again after a runner stop interrupted the clone, instead of using the partial repository', async () => {
    const repo = `acme/${randomUUID()}`;
    const head = await host.createRepo(repo);
    host.stallPacks = true;
    const sessionId = randomUUID();
    const first = await h.startRunner();
    h.server.sendCommand(attachCommand(sessionId, { repoUrl: host.url(repo) }));
    await vi.waitFor(() => {
      expect(host.stalledCount).toBe(1);
    });
    // The stop kills git mid-clone, as a crash would: no cleanup.
    await h.stopRunner(first);
    host.stallPacks = false;
    host.releaseStalled();
    await h.startRunner();
    const ready = await h.nth(sessionId, 'workspace.ready');
    expect(ready.payload.commit).toBe(head);
    const session = await h.nth(sessionId, 'session.ready');
    expect((await agentGit(session.payload.workdir, 'rev-parse', 'HEAD')).stdout.trim()).toBe(head);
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

  it('detects later pushes after buffer recovery without changing the saved checkout', async () => {
    const repo = `acme/${randomUUID()}`;
    const baseCommit = await host.createRepo(repo);
    const sessionId = randomUUID();
    const attach = attachCommand(sessionId, { repoUrl: host.url(repo), branch: BRANCH });
    const first = await h.startRunner();
    h.server.sendCommand(attach);
    const { workdir } = (await h.nth(sessionId, 'session.ready')).payload;
    await agentGit(workdir, 'commit', '--quiet', '--allow-empty', '-m', 'Before recovery');
    expect(await agentGit(workdir, 'push', '--quiet', 'origin', BRANCH)).toMatchObject({ code: 0 });
    await runDeniedTurn(sessionId, 1);
    const { headCommit } = (await h.nth(sessionId, 'branch.pushed')).payload;
    await agentGit(workdir, 'switch', '--quiet', '-c', 'keep-checkout');

    await h.stopRunner(first);
    await rm(join(sessionsRoot(h.dataDir), sessionId), { recursive: true });
    const recovering = await h.startRunner();
    const recoveryAttach = {
      ...attach,
      commandId: randomUUID(),
      nextSeq: h.storage.list(sessionId).at(-1)!.seq + 1,
      recovery: true as const,
      recoveryBranch: { branch: BRANCH, baseBranch: null, baseCommit, headCommit },
    };
    h.server.sendCommand(recoveryAttach);
    await h.nth(sessionId, 'agent.models', 2);
    await runDeniedTurn(sessionId, 2);
    expect(h.storage.ofType(sessionId, 'branch.pushed')).toHaveLength(1);
    await h.stopRunner(recovering);
    await h.startRunner();
    expect((await agentGit(workdir, 'symbolic-ref', '--short', 'HEAD')).stdout.trim()).toBe(
      'keep-checkout',
    );

    await agentGit(workdir, 'commit', '--quiet', '--allow-empty', '-m', 'After recovery');
    expect(
      await agentGit(workdir, 'push', '--quiet', 'origin', `HEAD:refs/heads/${BRANCH}`),
    ).toMatchObject({ code: 0 });
    await runDeniedTurn(sessionId, 3);
    expect(h.storage.ofType(sessionId, 'branch.created')).toHaveLength(1);
    expect(h.storage.ofType(sessionId, 'branch.pushed')[1]?.payload).toMatchObject({
      previousCommit: headCommit,
      headCommit: await host.head(repo, BRANCH),
    });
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

// Runs the fake agent's default turn, denying its command (an execute tool
// result), and waits for its end, where the runner checks for pushes.
async function runDeniedTurn(sessionId: string, n: number): Promise<void> {
  h.server.sendCommand(promptCommand(sessionId, 'look around'));
  const requested = await h.nth(sessionId, 'permission.requested', n);
  h.server.sendCommand(permissionCommand(sessionId, requested.payload.requestId, 'deny'));
  await h.nth(sessionId, 'turn.completed', n);
}
