import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GitCommandError } from '../src/git/git-command.js';
import { cloneFailureMessage, repoDirName } from '../src/session/workspace.js';
import { attachCommand, expectCompleteLog, Harness } from './helpers.js';

const exec = promisify(execFile);
let h: Harness;

beforeEach(async () => {
  h = await Harness.create();
});

afterEach(async () => {
  await h.cleanup();
});

// Creates a local repository with one commit and returns its file:// URL and commit.
async function makeRepo(): Promise<{ url: string; commit: string }> {
  const dir = join(h.dataDir, 'origin', 'demo-repo');
  await mkdir(dir, { recursive: true });
  const git = (...args: string[]) =>
    exec('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], {
      cwd: dir,
    });
  await git('init', '--quiet');
  await writeFile(join(dir, 'README.md'), '# demo\n');
  await git('add', 'README.md');
  await git('commit', '--quiet', '-m', 'initial');
  const { stdout } = await git('rev-parse', 'HEAD');
  return { url: `file://${dir}`, commit: stdout.trim() };
}

describe('workspace preparation', () => {
  it('clones the repository and reports its commit before session.ready', async () => {
    const { url, commit } = await makeRepo();
    const sessionId = randomUUID();
    await h.startRunner();
    h.server.sendCommand(attachCommand(sessionId, { repoUrl: url }));
    const ready = await h.nth(sessionId, 'session.ready');
    const workdir = join(h.dataDir, 'workspace', 'demo-repo');
    expect(ready.payload.workdir).toBe(workdir);
    await h.nth(sessionId, 'agent.models');
    expect(h.storage.list(sessionId).map((event) => event.type)).toEqual([
      'session.created',
      'workspace.cloning',
      'workspace.ready',
      'session.ready',
      'agent.models',
    ]);
    expect(h.storage.ofType(sessionId, 'workspace.ready')[0]!.payload).toEqual({
      path: workdir,
      repoUrl: url,
      commit,
    });
    expectCompleteLog(h.storage, sessionId);
  });

  it('runs Setup in the checkout after setting up its session branch', async () => {
    const { url } = await makeRepo();
    const sessionId = randomUUID();
    const branch = 'test/with-setup';
    h.storage.environmentHandler = (_sessionId, { requestId }) => ({
      status: 200,
      body: { requestId, variables: [] },
    });
    await h.startRunner();
    h.server.sendCommand({
      ...attachCommand(sessionId, { repoUrl: url, branch }),
      scripts: {
        setup: [
          {
            title: 'Inspect checkout',
            command: 'test -f README.md && test "$(git branch --show-current)" = "$ORCH_BRANCH"',
            timeLimitMinutes: 1,
          },
        ],
        cleanup: [],
      },
    });
    const checkout = await h.nth(sessionId, 'branch.created');
    const script = await h.nth(sessionId, 'script.started');
    expect(checkout.seq).toBeLessThan(script.seq);
    expect((await h.nth(sessionId, 'script.finished')).payload.outcome).toBe('succeeded');
    await h.nth(sessionId, 'session.ready');
  });

  it('reports a failed clone and leaves the workspace unavailable', async () => {
    const sessionId = randomUUID();
    const url = `file://${join(h.dataDir, 'does-not-exist.git')}`;
    await h.startRunner();
    h.server.sendCommand(attachCommand(sessionId, { repoUrl: url }));
    const error = await h.nth(sessionId, 'agent.error');
    expect(error.payload).toMatchObject({ code: 'clone_failed', fatal: true, turnId: null });
    expect(h.storage.ofType(sessionId, 'workspace.ready')).toEqual([]);
    expect(h.storage.ofType(sessionId, 'session.ready')).toEqual([]);
    expectCompleteLog(h.storage, sessionId);
  });
});

describe('cloneFailureMessage', () => {
  it('keeps the safe Git diagnostic without copying URL credentials or remote output', () => {
    const url = 'https://fake-user:fake-password@example.test/acme/hidden?private=fake-query';
    const error = new GitCommandError(
      `git clone failed (exit 128): remote: fake-upstream-secret\nfatal: Authentication failed for '${url}'`,
      128,
    );
    const message = cloneFailureMessage(url, error, 'grant_missing');
    expect(message).toContain(
      "(git: fatal: Authentication failed for 'https://example.test/acme/hidden')",
    );
    expect(message).not.toContain('fake-');
  });
});

describe('repoDirName', () => {
  it.each([
    ['https://github.com/octocat/Hello-World.git', 'Hello-World'],
    ['https://github.com/octocat/Hello-World', 'Hello-World'],
    ['https://example.com/a/b/', 'b'],
    ['https://example.com/', 'repo'],
    ['https://example.com/..', 'repo'],
    ['https://example.com/we%20ird$name.git', 'we-20ird-name'],
  ])('%s → %s', (url, name) => {
    expect(repoDirName(url)).toBe(name);
  });
});
