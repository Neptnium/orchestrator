import { execFileSync } from 'node:child_process';
import {
  mkdir,
  mkdtemp,
  realpath,
  rename,
  rm,
  symlink,
  truncate,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MAX_WORKSPACE_LIST_ENTRIES,
  MAX_WORKSPACE_READ_BYTES,
  WorkspaceRpcResultSchema,
  type WorkspaceRequest,
} from '@app/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { secrets } from '../src/secrets.js';
import { workspaceRpc } from '../src/workspace/rpc.js';

let data: string;
let root: string;

beforeEach(async () => {
  data = await mkdtemp(join(tmpdir(), 'workspace-rpc-'));
  root = join(data, 'workspace', 'repo');
  await mkdir(root, { recursive: true });
});

afterEach(async () => {
  await rm(data, { recursive: true, force: true });
});

function git(...args: string[]): string {
  return execFileSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function initRepo(): void {
  git('init', '-b', 'topic');
  git('config', 'user.email', 'workspace@example.test');
  git('config', 'user.name', 'Workspace test');
}

async function rpc(request: WorkspaceRequest) {
  return WorkspaceRpcResultSchema.parse(await workspaceRpc(data, root, request));
}

async function file(path: string, maxBytes = MAX_WORKSPACE_READ_BYTES) {
  return rpc({ op: 'read', path, maxBytes });
}

async function listing(path = '') {
  const result = await rpc({ op: 'list', path });
  if (result.status !== 'ok' || result.response.op !== 'list')
    throw new Error(JSON.stringify(result));
  return result.response;
}

describe('workspace RPC', () => {
  it('marks Git entries and directories and counts renames, deletions and new files once', async () => {
    initRepo();
    for (const dir of ['src', 'clean', 'old', 'dest']) await mkdir(join(root, dir));
    await Promise.all([
      writeFile(join(root, '.gitignore'), 'ignored/\n*.tmp\n'),
      writeFile(join(root, 'src', 'modified'), 'before'),
      writeFile(join(root, 'src', 'deleted'), 'delete me'),
      writeFile(join(root, 'old', 'rename'), 'move me'),
      writeFile(join(root, 'old', 'stay'), 'still here'),
      writeFile(join(root, 'dest', 'stay'), 'still here'),
      writeFile(join(root, 'clean', 'tracked'), 'stable'),
    ]);
    git('add', '.');
    git('commit', '-m', 'start');
    git('branch', 'upstream');
    git('branch', '--set-upstream-to=upstream');
    git('commit', '--allow-empty', '-m', 'ahead');
    const headCommit = git('rev-parse', 'HEAD');
    git('mv', 'old/rename', 'dest/renamed');
    git('rm', 'src/deleted');
    await Promise.all([
      mkdir(join(root, 'fresh')),
      mkdir(join(root, 'ignored')),
      writeFile(join(root, 'src', 'modified'), 'modified!'),
      writeFile(join(root, 'src', 'untracked'), 'new'),
      writeFile(join(root, 'src', 'added'), 'staged'),
      writeFile(join(root, 'src', 'ignored.tmp'), 'ignored'),
    ]);
    git('add', 'src/added');

    expect((await listing()).entries.map(({ name, git }) => [name, git])).toEqual([
      ['clean', 'clean'],
      ['dest', 'modified'],
      ['fresh', 'new'],
      ['ignored', 'ignored'],
      ['old', 'modified'],
      ['src', 'modified'],
      ['.gitignore', 'clean'],
    ]);
    expect((await listing('src')).entries).toEqual([
      { name: 'added', type: 'file', size: 6, git: 'new' },
      { name: 'ignored.tmp', type: 'file', size: 7, git: 'ignored' },
      { name: 'modified', type: 'file', size: 9, git: 'modified' },
      { name: 'untracked', type: 'file', size: 3, git: 'new' },
    ]);
    expect((await listing('dest')).entries[0]).toMatchObject({ name: 'renamed', git: 'modified' });
    expect(await file('src/ignored.tmp')).toMatchObject({
      status: 'ok',
      response: { git: 'ignored' },
    });
    expect(await rpc({ op: 'git_summary' })).toEqual({
      status: 'ok',
      response: {
        op: 'git_summary',
        isRepository: true,
        branch: 'topic',
        headCommit,
        upstream: 'upstream',
        ahead: 1,
        behind: 0,
        changes: { modified: 2, new: 2, deleted: 1, conflicted: 0 },
        changedFiles: 5,
      },
    });
    git('checkout', '--detach');
    expect(await rpc({ op: 'git_summary' })).toMatchObject({
      status: 'ok',
      response: { branch: null, upstream: null, ahead: null, behind: null },
    });
  });

  it('marks files in an untracked nested repository as new', async () => {
    initRepo();
    git('commit', '--allow-empty', '-m', 'outer repository');
    const nested = 'vendor/lib';
    await mkdir(join(root, nested, 'src'), { recursive: true });
    await writeFile(join(root, nested, 'README'), 'nested repository');
    await writeFile(join(root, nested, 'src', 'index.ts'), 'export {};');
    git('-C', nested, 'init', '-b', 'topic');
    git('-C', nested, 'add', '.');
    git(
      '-C',
      nested,
      '-c',
      'user.email=workspace@example.test',
      '-c',
      'user.name=Workspace test',
      'commit',
      '-m',
      'nested repository',
    );

    expect((await listing(nested)).entries.map(({ name, git }) => [name, git])).toEqual([
      ['src', 'new'],
      ['README', 'new'],
    ]);
    expect(await file(`${nested}/src/index.ts`)).toMatchObject({
      status: 'ok',
      response: { content: 'export {};', git: 'new' },
    });
    expect(await rpc({ op: 'git_summary' })).toMatchObject({
      status: 'ok',
      response: { changes: { new: 1 }, changedFiles: 1 },
    });
  });

  it('marks an uninitialized tracked submodule directory as clean', async () => {
    initRepo();
    git('commit', '--allow-empty', '-m', 'submodule target');
    const target = git('rev-parse', 'HEAD');
    git('update-index', '--add', '--cacheinfo', `160000,${target},sub`);
    await writeFile(join(root, '.gitmodules'), '[submodule "sub"]\n  path = sub\n  url = ../sub\n');
    git('add', '.gitmodules');
    git('commit', '-m', 'track the submodule');
    // A clone without recursive submodule initialization leaves this directory empty.
    await mkdir(join(root, 'sub'));

    expect((await listing()).entries).toContainEqual({
      name: 'sub',
      type: 'directory',
      size: null,
      git: 'clean',
    });
  });

  it('reports an unborn branch and marks an unmerged entry as conflicted', async () => {
    initRepo();
    expect(await rpc({ op: 'git_summary' })).toMatchObject({
      status: 'ok',
      response: { isRepository: true, branch: 'topic', headCommit: null },
    });
    await writeFile(join(root, 'conflict'), 'base\n');
    git('add', 'conflict');
    git('commit', '-m', 'base');
    git('switch', '-c', 'other');
    await writeFile(join(root, 'conflict'), 'other\n');
    git('commit', '-am', 'other');
    git('switch', 'topic');
    await writeFile(join(root, 'conflict'), 'topic\n');
    git('commit', '-am', 'topic');
    expect(() => git('merge', 'other')).toThrow();
    expect((await listing()).entries[0]).toMatchObject({ name: 'conflict', git: 'conflicted' });
    expect(await rpc({ op: 'git_summary' })).toMatchObject({
      status: 'ok',
      response: { changedFiles: 1, changes: { conflicted: 1 } },
    });
  });

  it.each(['invalid index', 'oversized output'])(
    'serves the tree and file preview when Git has %s',
    async (failure) => {
      initRepo();
      await writeFile(join(root, 'visible'), 'preview');
      git('add', 'visible');

      if (failure === 'invalid index') {
        await writeFile(join(root, '.git', 'index'), 'invalid');
      } else {
        const blob = git('hash-object', 'visible');
        const index = Array.from(
          { length: 17_000 },
          (_, i) => `100644 ${blob}\tbulk/${'x'.repeat(245)}${i.toString().padStart(5, '0')}\0`,
        ).join('');
        // Populate only the index. Git emits over 4 MiB of paths without
        // requiring the test to create thousands of files.
        execFileSync('git', ['update-index', '-z', '--index-info'], { cwd: root, input: index });
      }

      expect(await rpc({ op: 'list', path: '' })).toMatchObject({
        status: 'ok',
        response: { entries: [{ name: 'visible', type: 'file', size: 7, git: null }] },
      });
      expect(await file('visible')).toMatchObject({
        status: 'ok',
        response: { kind: 'text', content: 'preview', git: null },
      });
      expect(await rpc({ op: 'git_summary' })).toMatchObject({
        status: 'error',
        error: { code: 'internal' },
      });
    },
  );

  it('lists symbolic links but only opens targets inside the readable workspace', async () => {
    initRepo();
    await mkdir(join(data, 'runner'));
    await writeFile(join(data, 'runner', 'private'), 'runner state');
    await writeFile(join(root, 'public'), 'public');
    await symlink(join(await realpath(root), 'public'), join(root, 'absolute'));
    await symlink('../../runner/missing', join(root, 'dangling'));
    await symlink('../../runner', join(root, 'escape'));
    await symlink('escape/private', join(root, 'indirect'));
    await symlink('.git', join(root, 'metadata'));
    await symlink('public', join(root, 'internal'));
    expect((await listing()).entries.map(({ name, type }) => [name, type])).toEqual([
      ['absolute', 'symlink'],
      ['dangling', 'symlink'],
      ['escape', 'symlink'],
      ['indirect', 'symlink'],
      ['internal', 'symlink'],
      ['metadata', 'symlink'],
      ['public', 'file'],
    ]);
    for (const path of ['dangling', 'escape/private', 'indirect', 'metadata/config']) {
      expect(await file(path)).toMatchObject({
        status: 'error',
        error: { code: 'outside_workspace' },
      });
    }
    expect(await rpc({ op: 'list', path: 'escape' })).toMatchObject({
      status: 'error',
      error: { code: 'outside_workspace' },
    });
    expect(await file('internal')).toMatchObject({ status: 'ok', response: { content: 'public' } });
    expect(await file('absolute')).toMatchObject({ status: 'ok', response: { content: 'public' } });
    await rename(root, join(data, 'moved'));
    await symlink(join(data, 'runner'), root);
    expect(await file('private')).toMatchObject({
      status: 'error',
      error: { code: 'workspace_unavailable' },
    });
  });

  it('uses the target Git mark when previewing files through symbolic links', async () => {
    initRepo();
    await mkdir(join(root, 'real'));
    await writeFile(join(root, '.gitignore'), '*.tmp\n');
    await writeFile(join(root, 'real', 'tracked.txt'), 'original');
    git('add', '.');
    git('commit', '-m', 'track a file');
    await writeFile(join(root, 'real', 'tracked.txt'), 'modified');
    await writeFile(join(root, 'real', 'new.txt'), 'untracked');
    await writeFile(join(root, 'real', 'ignored.tmp'), 'ignored');
    await symlink('real', join(root, 'alias'));
    await symlink('real/tracked.txt', join(root, 'file-link'));

    const entries = (await listing('alias')).entries;
    expect(entries.map(({ name, git }) => [name, git])).toEqual([
      ['ignored.tmp', 'ignored'],
      ['new.txt', 'new'],
      ['tracked.txt', 'modified'],
    ]);
    for (const entry of entries) {
      const path = `alias/${entry.name}`;
      expect(await file(path)).toMatchObject({
        status: 'ok',
        response: { path, git: entry.git },
      });
    }
    expect(await file('file-link')).toMatchObject({
      status: 'ok',
      response: { path: 'file-link', content: 'modified', git: 'modified' },
    });
  });

  it('caps reads and classifies bytes without splitting UTF-8 characters', async () => {
    await writeFile(join(root, 'binary'), Buffer.from([0x61, 0x00, 0x62]));
    await writeFile(join(root, 'invalid'), Buffer.from([0x61, 0xff]));
    await writeFile(join(root, 'text'), 'a💡b');
    expect(await file('binary', 1)).toMatchObject({
      status: 'ok',
      response: { kind: 'binary', content: null, truncated: false, git: null },
    });
    expect(await file('invalid')).toMatchObject({ status: 'ok', response: { kind: 'binary' } });
    expect(await file('text', 4)).toMatchObject({
      status: 'ok',
      response: { kind: 'text', content: 'a', size: 6, truncated: true },
    });
    const huge = join(root, 'huge');
    await writeFile(huge, 'x'.repeat(MAX_WORKSPACE_READ_BYTES - 1) + '💡');
    await truncate(huge, 100 * 1024 * 1024);
    expect(await file('huge')).toMatchObject({
      status: 'ok',
      response: {
        kind: 'text',
        content: 'x'.repeat(MAX_WORKSPACE_READ_BYTES - 1),
        size: 100 * 1024 * 1024,
        truncated: true,
      },
    });
    expect(await rpc({ op: 'git_summary' })).toMatchObject({
      status: 'ok',
      response: { isRepository: false, branch: null, changedFiles: 0 },
    });
  });

  it('caps and sorts a large directory and reports entry type errors', async () => {
    await mkdir(join(root, 'zzz'));
    for (let offset = 0; offset < MAX_WORKSPACE_LIST_ENTRIES + 2; offset += 40) {
      await Promise.all(
        Array.from({ length: 40 }, (_, i) =>
          writeFile(join(root, (offset + i).toString().padStart(4, '0')), ''),
        ),
      );
    }
    const result = await listing();
    expect(result.truncated).toBe(true);
    expect(result.entries).toHaveLength(MAX_WORKSPACE_LIST_ENTRIES);
    expect(result.entries[0]).toMatchObject({ name: 'zzz', type: 'directory', size: null });
    expect(result.entries[1]?.name).toBe('0000');
    expect(result.entries.at(-1)?.name).toBe('0998');
    expect(await file('zzz')).toMatchObject({ status: 'error', error: { code: 'not_a_file' } });
    expect(await file('missing')).toMatchObject({ status: 'error', error: { code: 'not_found' } });
    expect(await rpc({ op: 'list', path: '0000' })).toMatchObject({
      status: 'error',
      error: { code: 'not_a_directory' },
    });
  });

  it('redacts known content and omits paths that contain a known secret', async () => {
    const marker = 'workspace-redaction-fixture';
    secrets.add(marker);
    await writeFile(join(root, marker), 'hidden');
    await writeFile(join(root, 'visible'), `value: ${marker}`);
    expect((await listing()).entries.map(({ name }) => name)).toEqual(['visible']);
    expect(await file(marker)).toMatchObject({ status: 'error', error: { code: 'not_found' } });
    expect(await file('visible')).toMatchObject({
      status: 'ok',
      response: { content: 'value: [redacted]', truncated: false },
    });
    expect(await file('visible', 15)).toMatchObject({
      status: 'ok',
      response: { content: 'value: [redacte', truncated: true },
    });
  });
});
