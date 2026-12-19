import { execFileSync } from 'node:child_process';
import { constants } from 'node:fs';
import { mkdir, mkdtemp, open, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MAX_WORKSPACE_PATCH_BYTES,
  MAX_WORKSPACE_REVIEW_FILES,
  WorkspaceRequestSchema,
  WorkspaceRpcResultSchema,
  type WorkspaceRequest,
  type WorkspaceResponse,
} from '@app/protocol';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { reviewWorkspace } from './diff.js';
import { workspaceRpc } from './rpc.js';

let data: string;
let checkout: string;
let base: string;
let first: string;
let second: string;

function git(...args: string[]): string {
  return execFileSync(
    'git',
    ['-c', 'user.name=Review Fixture', '-c', 'user.email=review@example.invalid', ...args],
    {
      cwd: checkout,
      encoding: 'utf8',
    },
  ).trim();
}

function write(path: string, value: string | Buffer) {
  return writeFile(join(checkout, path), value);
}

function commit(message: string): string {
  git('add', '--all');
  git('commit', '-qm', message);
  return git('rev-parse', 'HEAD');
}

async function result<T extends Extract<WorkspaceRequest, { repository: string }>['op']>(
  request: Extract<WorkspaceRequest, { op: T }> & { op: T },
): Promise<Extract<WorkspaceResponse, { op: T }>> {
  const validated = WorkspaceRequestSchema.parse(request);
  const response = WorkspaceRpcResultSchema.parse(await workspaceRpc(data, checkout, validated));
  if (response.status !== 'ok') throw new Error(JSON.stringify(response.error));
  expect(response.response.op).toBe(validated.op);
  return response.response as Extract<WorkspaceResponse, { op: T }>;
}

const target = { repository: 'root', directory: '', baseBranch: 'main' } as const;

beforeEach(async () => {
  data = await mkdtemp(join(tmpdir(), 'workspace-diff-'));
  checkout = join(data, 'workspace', 'repo');
  await mkdir(checkout, { recursive: true });
  git('init', '-qb', 'main');
  await write('file.ts', 'const value = 0;\n');
  await write('old.txt', 'one\ntwo\nthree\n');
  base = commit('Base');
  git('switch', '-qc', 'feature');
  await write('file.ts', 'const value = 1;\n');
  first = commit('First');
  git('mv', 'old.txt', 'new.txt');
  second = commit('Rename');
});

afterEach(async () => {
  await rm(data, { force: true, recursive: true });
});

it('lists commits since the base and compares working, branch, commit and range scopes', async () => {
  await write('file.ts', 'const value = 2;\n');
  git('add', 'file.ts');
  await write('file.ts', 'const value = 3;\n');
  await write('untracked.txt', 'untracked\n');
  const commits = await result({ ...target, op: 'review_commits' });
  expect(commits.commits).toEqual([
    { sha: second, subject: 'Rename' },
    { sha: first, subject: 'First' },
  ]);
  const uncommitted = { scope: 'uncommitted' } as const;
  const working = await result({ ...target, op: 'review_changes', comparison: uncommitted });
  expect(working.snapshot).toEqual(commits.snapshot);
  expect(working.files).toMatchObject([
    { path: 'file.ts', status: 'modified', additions: 1, deletions: 1 },
    { path: 'untracked.txt', status: 'added', additions: 1, deletions: 0 },
  ]);
  const patch = await result({
    ...target,
    op: 'review_patch',
    comparison: uncommitted,
    path: 'file.ts',
  });
  expect(patch.identity).toBe(working.files[0]?.identity);
  expect(patch.patch).toContain('-const value = 1;\n+const value = 3;');
  const newPatch = await result({
    ...target,
    op: 'review_patch',
    comparison: uncommitted,
    path: 'untracked.txt',
  });
  expect(newPatch.patch).toContain('+untracked\n');

  const branch = await result({ ...target, op: 'review_changes', comparison: { scope: 'branch' } });
  expect(branch.files).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        path: 'new.txt',
        previousPath: 'old.txt',
        status: 'renamed',
        additions: 0,
        deletions: 0,
      }),
      expect.objectContaining({ path: 'untracked.txt', status: 'added' }),
    ]),
  );
  const rename = await result({
    ...target,
    op: 'review_patch',
    comparison: { scope: 'commit', commit: second },
    path: 'new.txt',
  });
  expect(rename.patch).toContain('rename from old.txt\nrename to new.txt');
  const range = await result({
    ...target,
    op: 'review_changes',
    comparison: { scope: 'range', from: base, to: second },
  });
  expect(range.files.map(({ path }) => path)).toEqual(['file.ts', 'new.txt']);

  await write('file.ts', 'const value = 4;\n');
  const edited = await result({ ...target, op: 'review_changes', comparison: uncommitted });
  expect(edited.snapshot.workingTree).not.toBe(working.snapshot.workingTree);
  expect(edited.files[0]?.identity).not.toBe(working.files[0]?.identity);
  expect(edited.files[1]?.identity).toBe(working.files[1]?.identity);
});

it('caps changed files and patches and omits binary patch text', async () => {
  await write('binary', Buffer.from([1, 0, 2]));
  await write('large.txt', 'line\n'.repeat(MAX_WORKSPACE_PATCH_BYTES / 4));
  git('add', 'binary', 'large.txt');
  await Promise.all(
    Array.from({ length: MAX_WORKSPACE_REVIEW_FILES + 1 }, (_, index) =>
      write(`sample-${index}.txt`, 'one line\n'),
    ),
  );
  const comparison = { scope: 'uncommitted' } as const;
  const changes = await result({ ...target, op: 'review_changes', comparison });
  expect(changes.files).toHaveLength(MAX_WORKSPACE_REVIEW_FILES);
  expect(changes.truncated).toBe(true);
  for (const [path, kind] of [
    ['binary', 'binary'],
    ['large.txt', 'too_large'],
  ] as const) {
    expect(await result({ ...target, op: 'review_patch', comparison, path })).toMatchObject({
      kind,
      patch: null,
    });
  }
});

it('limits repository and requested file paths to the workspace', async () => {
  await writeFile(join(data, 'outside.txt'), 'outside\n');
  await symlink(join(data, 'outside.txt'), join(checkout, 'outside.txt'));
  const comparison = { scope: 'uncommitted' } as const;
  await expect(
    workspaceRpc(data, checkout, {
      ...target,
      op: 'review_patch',
      comparison,
      path: 'outside.txt',
    }),
  ).resolves.toMatchObject({ status: 'error', error: { code: 'outside_workspace' } });
  await expect(
    workspaceRpc(data, checkout, {
      ...target,
      op: 'review_patch',
      comparison,
      path: '../outside.txt',
    }),
  ).resolves.toMatchObject({ status: 'error', error: { code: 'outside_workspace' } });
  await symlink(checkout, join(checkout, 'alias'));
  await expect(
    workspaceRpc(data, checkout, {
      ...target,
      op: 'review_commits',
      directory: 'alias',
    }),
  ).resolves.toMatchObject({ status: 'error' });
});

it('selects a nested repository and a linked worktree without reading the parent checkout', async () => {
  const repository = 'b00b0000-0000-4000-8000-000000000001';
  const nested = await workspaceRpc(data, join(data, 'workspace'), {
    ...target,
    repository,
    directory: 'repo',
    op: 'review_commits',
  });
  expect(nested).toMatchObject({
    status: 'ok',
    response: { repository, commits: [{ sha: second }, { sha: first }] },
  });

  const sessionDir = join(data, 'workspace', '.sessions', 'worker');
  git('worktree', 'add', '--quiet', '--detach', sessionDir, 'HEAD');
  await writeFile(join(sessionDir, 'new.txt'), 'updated in linked checkout\n');
  const linked = await workspaceRpc(data, sessionDir, {
    ...target,
    op: 'review_changes',
    comparison: { scope: 'uncommitted' },
  });
  expect(linked).toMatchObject({
    status: 'ok',
    response: { files: [{ path: 'new.txt', status: 'modified' }] },
  });
});

it('changes the diff identity when a symbolic link is retargeted', async () => {
  const link = join(checkout, 'pointer');
  const comparison = { scope: 'uncommitted' } as const;
  const request = { ...target, op: 'review_changes', comparison } as const;
  await symlink('new.txt', link);
  commit('Link');
  await rm(link);
  await symlink('file.ts', link);
  const firstVersion = await result(request);
  await rm(link);
  await symlink('missing', link);
  const secondVersion = await result(request);
  expect(firstVersion.files).toMatchObject([{ path: 'pointer', status: 'modified' }]);
  expect(secondVersion.files[0]?.identity).not.toBe(firstVersion.files[0]?.identity);
  expect(secondVersion.snapshot.workingTree).not.toBe(firstVersion.snapshot.workingTree);
});

it.each(['main', 'feature'])(
  'samples working files once during a branch patch from %s',
  async (baseBranch) => {
    await write('file.ts', 'const value = 2;\n');
    await write('untracked.txt', 'untracked\n');
    const reads: { path: string; count: () => number }[] = [];
    const response = await reviewWorkspace(
      checkout,
      '.git',
      async (path) => {
        const file = await open(join(checkout, path), 'r');
        const read = vi.spyOn(file, 'read');
        reads.push({ path, count: () => read.mock.calls.length });
        return file;
      },
      {
        ...target,
        baseBranch,
        op: 'review_patch',
        comparison: { scope: 'branch' },
        path: 'untracked.txt',
      },
      AbortSignal.timeout(5000),
    );
    if (response.status !== 'ok' || response.response.op !== 'review_patch') {
      throw new Error(JSON.stringify(response));
    }
    expect(response.response.kind).toBe('text');
    expect(response.response.patch).toContain('+untracked\n');
    const count = (path: string) =>
      reads
        .filter((sample) => sample.path === path)
        .reduce((total, sample) => total + sample.count(), 0);
    expect(count('file.ts')).toBe(1);
    expect(count('untracked.txt')).toBe(1);
  },
);

it('skips an untracked file that becomes a FIFO after Git enumerates it', async () => {
  await write('untracked.pipe', 'regular before enumeration\n');
  await write('untracked.txt', 'visible\n');
  const response = await reviewWorkspace(
    checkout,
    '.git',
    async (path) => {
      const file = join(checkout, path);
      if (path === 'untracked.pipe') {
        await rm(file);
        execFileSync('mkfifo', [file]);
      }
      return open(file, constants.O_RDONLY | constants.O_NONBLOCK);
    },
    { ...target, op: 'review_changes', comparison: { scope: 'uncommitted' } },
    AbortSignal.timeout(5000),
  );
  expect(response).toMatchObject({
    status: 'ok',
    response: { files: [{ path: 'untracked.txt' }] },
  });
});

it('resamples a file replaced during patch generation', async () => {
  await write('untracked.txt', 'before\n');
  let opened = false;
  const response = await reviewWorkspace(
    checkout,
    '.git',
    async (path) => {
      if (opened) {
        await write('replacement.tmp', 'after!\n');
        await rename(join(checkout, 'replacement.tmp'), join(checkout, path));
      }
      opened = true;
      return open(join(checkout, path), 'r');
    },
    { ...target, op: 'review_patch', comparison: { scope: 'uncommitted' }, path: 'untracked.txt' },
    AbortSignal.timeout(5000),
  );
  expect(response).toMatchObject({ status: 'error', error: { code: 'busy' } });
});
