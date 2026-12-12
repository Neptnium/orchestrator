import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { parseEventPayload } from '@app/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { describePush, remoteBranchHead } from './push-detection.js';

const exec = promisify(execFile);
const ENV = {
  PATH: process.env.PATH ?? '',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.invalid',
};

let dir: string;

async function git(...args: string[]): Promise<string> {
  const { stdout } = await exec('git', args, { cwd: dir, env: ENV });
  return stdout.trim();
}

// Writes a file and commits it; returns the commit.
async function commit(file: string, content: string, message: string): Promise<string> {
  await writeFile(join(dir, file), content);
  await git('add', file);
  await git('commit', '--quiet', '-m', message);
  return git('rev-parse', 'HEAD');
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'orch-push-'));
  await git('init', '--quiet', '--initial-branch=main');
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('describePush', () => {
  it('lists a first push against the base, newest first, and is a valid branch.pushed', async () => {
    const base = await commit('a.txt', 'a\n', 'Base');
    const one = await commit('b.txt', 'b\n', 'Add b\n\nWith a body.');
    const two = await commit('c.txt', 'c\n', 'Add c');
    const push = await describePush(dir, 'ws/x/root', two, {
      previousCommit: null,
      baseCommit: base,
    });
    expect(push).toEqual({
      branch: 'ws/x/root',
      headCommit: two,
      previousCommit: null,
      forced: false,
      commitCount: 2,
      commits: [
        {
          sha: two,
          subject: 'Add c',
          authoredAt: expect.stringMatching(/Z$/) as string,
          replaces: null,
        },
        {
          sha: one,
          subject: 'Add b',
          authoredAt: expect.stringMatching(/Z$/) as string,
          replaces: null,
        },
      ],
    });
    expect(() => parseEventPayload('branch.pushed', push)).not.toThrow();
  });

  it('lists only what a later push added', async () => {
    const base = await commit('a.txt', 'a\n', 'Base');
    const first = await commit('b.txt', 'b\n', 'Add b');
    const second = await commit('c.txt', 'c\n', 'Add c');
    const push = await describePush(dir, 'b', second, { previousCommit: first, baseCommit: base });
    expect(push).toMatchObject({ previousCommit: first, forced: false, commitCount: 1 });
    expect(push.commits.map((entry) => entry.sha)).toEqual([second]);
  });

  it('pairs a reworded commit of a forced push with the one it rewrites', async () => {
    const base = await commit('a.txt', 'a\n', 'Base');
    const old = await commit('b.txt', 'b\n', 'Add b');
    await git('commit', '--quiet', '--amend', '-m', 'Add b, reworded');
    const reworded = await git('rev-parse', 'HEAD');
    const push = await describePush(dir, 'b', reworded, { previousCommit: old, baseCommit: base });
    expect(push).toMatchObject({ forced: true, commitCount: 1 });
    expect(push.commits).toEqual([
      expect.objectContaining({ sha: reworded, subject: 'Add b, reworded', replaces: old }),
    ]);
    expect(() => parseEventPayload('branch.pushed', push)).not.toThrow();
  });

  it('does not pair an amend that changes the content', async () => {
    const base = await commit('a.txt', 'a\n', 'Base');
    const old = await commit('b.txt', 'b\n', 'Add b');
    await writeFile(join(dir, 'b.txt'), 'b changed\n');
    await git('commit', '--quiet', '--amend', '-a', '--no-edit');
    const amended = await git('rev-parse', 'HEAD');
    const push = await describePush(dir, 'b', amended, { previousCommit: old, baseCommit: base });
    expect(push.forced).toBe(true);
    expect(push.commits.map((entry) => entry.replaces)).toEqual([null]);
  });

  it('does not pair commits that differ only by indentation (patch-id --verbatim)', async () => {
    const base = await commit('f.py', 'if x:\n    a()\n', 'Base');
    const old = await commit('f.py', 'if x:\n    a()\nb()\n', 'Call b');
    await git('reset', '--quiet', '--hard', base);
    const indented = await commit('f.py', 'if x:\n    a()\n    b()\n', 'Call b');
    const push = await describePush(dir, 'b', indented, { previousCommit: old, baseCommit: base });
    expect(push.forced).toBe(true);
    expect(push.commits.map((entry) => entry.replaces)).toEqual([null]);
  });

  it('pairs each commit of a rebase once', async () => {
    const base = await commit('a.txt', 'a\n', 'Base');
    await git('checkout', '--quiet', '-b', 'work');
    const one = await commit('b.txt', 'b\n', 'Add b');
    const two = await commit('c.txt', 'c\n', 'Add c');
    await git('checkout', '--quiet', 'main');
    await commit('d.txt', 'd\n', 'Upstream change');
    await git('checkout', '--quiet', 'work');
    await git('rebase', '--quiet', 'main');
    const head = await git('rev-parse', 'HEAD');
    const [newTwo, newOne] = (await git('rev-list', '--max-count=2', head)).split('\n');
    const push = await describePush(dir, 'work', head, { previousCommit: two, baseCommit: base });
    expect(push).toMatchObject({ forced: true });
    expect(push.commits.map(({ sha, replaces }) => ({ sha, replaces }))).toEqual(
      expect.arrayContaining([
        { sha: newTwo, replaces: two },
        { sha: newOne, replaces: one },
      ]),
    );
    expect(() => parseEventPayload('branch.pushed', push)).not.toThrow();
  });

  it('counts from the base when the previous head is not in the clone', async () => {
    const base = await commit('a.txt', 'a\n', 'Base');
    const head = await commit('b.txt', 'b\n', 'Add b');
    const lost = 'f'.repeat(40);
    const push = await describePush(dir, 'b', head, { previousCommit: lost, baseCommit: base });
    expect(push).toMatchObject({ previousCommit: lost, forced: true, commitCount: 1 });
    expect(push.commits.map((entry) => entry.replaces)).toEqual([null]);
  });

  it('lists at most 50 commits and counts the others', async () => {
    const base = await commit('a.txt', 'a\n', 'Base');
    for (let index = 0; index < 52; index++) {
      await git('commit', '--quiet', '--allow-empty', '-m', `Empty ${String(index)}`);
    }
    const head = await git('rev-parse', 'HEAD');
    const push = await describePush(dir, 'b', head, { previousCommit: null, baseCommit: base });
    expect(push.commitCount).toBe(52);
    expect(push.commits).toHaveLength(50);
    expect(push.commits[0]?.subject).toBe('Empty 51');
  });
});

describe('remoteBranchHead', () => {
  it('reads the remote-tracking branch, or null before the first push', async () => {
    const head = await commit('a.txt', 'a\n', 'Base');
    expect(await remoteBranchHead(dir, 'ws/x/root')).toBeNull();
    await git('update-ref', 'refs/remotes/origin/ws/x/root', head);
    expect(await remoteBranchHead(dir, 'ws/x/root')).toBe(head);
  });
});
