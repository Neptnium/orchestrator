// After a reset a shared sandbox's workspace is empty: whichever session
// prepares first clones the common checkout, linked sessions included, and
// the others reuse it. Real git on a local repository, behind a `git` stub
// that counts the clones.
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GitCommandError } from '../src/git/git-command.js';
import { SharedCheckoutUnavailableError } from '../src/session/linked-workspace.js';
import {
  cloneFailureMessage,
  cloneRepository,
  prepareLinkedWorkspace,
  type LinkedSeed,
} from '../src/session/workspace.js';

const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
const originalPath = process.env['PATH'];
let dir: string;
let origin: string;
let root: string;
let head: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'linked-workspace-'));
  origin = join(dir, 'origin');
  root = join(dir, 'workspace');
  // The runtime creates the workspace root before preparing checkouts.
  await mkdir(root, { recursive: true });
  execFileSync(realGit, ['init', '--quiet', '--initial-branch=main', origin]);
  const git = (...args: string[]) =>
    execFileSync(realGit, args, {
      cwd: origin,
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 't',
        GIT_AUTHOR_EMAIL: 't@example.test',
        GIT_COMMITTER_NAME: 't',
        GIT_COMMITTER_EMAIL: 't@example.test',
      },
    });
  git('commit', '--quiet', '--allow-empty', '-m', 'first');
  head = git('rev-parse', 'HEAD').trim();
  // Counts every clone, then hands over to the real git.
  const bin = join(dir, 'bin');
  await mkdir(bin);
  await writeFile(join(dir, 'clones'), '');
  await writeFile(
    join(bin, 'git'),
    `#!/bin/sh
for arg in "$@"; do
  if [ "$arg" = clone ]; then
    printf x >> '${join(dir, 'clones')}'
    # A held first clone, for a session stopped while it clones.
    if [ -e '${join(dir, 'hold-first')}' ] && [ "$(wc -c < '${join(dir, 'clones')}')" -le 1 ]; then
      sleep 30
    fi
  fi
done
exec '${realGit}' "$@"
`,
  );
  await chmod(join(bin, 'git'), 0o755);
  process.env['PATH'] = `${bin}:${originalPath ?? ''}`;
});

afterEach(async () => {
  process.env['PATH'] = originalPath;
  await rm(dir, { recursive: true, force: true });
});

const common = () => join(root, 'app');
const linked = (sessionId: string) => join(root, '.sessions', sessionId);
const seed = (repoUrl = origin): LinkedSeed => ({ repoUrl, config: [], retry: { delaysMs: [] } });
const clones = async () => (await readFile(join(dir, 'clones'), 'utf8')).length;
const signal = () => new AbortController().signal;

/**
 * The runner's workspace queue (`serializeWorkspace` in runner.ts): one
 * preparation at a time, in order.
 *
 * @returns A function running each preparation after the previous one settled.
 */
function workspaceQueue() {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(prepare: () => Promise<T>): Promise<T> => {
    const result = tail.then(prepare);
    tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };
}

describe('linked workspaces after a reset', () => {
  it('links to the common checkout the session in it cloned, without cloning again', async () => {
    expect(await cloneRepository(origin, common(), signal())).toBe(head);
    expect(
      await prepareLinkedWorkspace(common(), linked('s1'), 's1', signal(), undefined, seed()),
    ).toBe(head);
    expect((await stat(join(linked('s1'), '.git'))).isFile()).toBe(true);
    expect(await clones()).toBe(1);
  });

  it('seeds the missing common checkout from a linked session', async () => {
    expect(
      await prepareLinkedWorkspace(common(), linked('s2'), 's2', signal(), undefined, seed()),
    ).toBe(head);
    expect((await stat(join(common(), '.git'))).isDirectory()).toBe(true);
    expect(await clones()).toBe(1);
  });

  it('clones once when two linked sessions race to prepare', async () => {
    const results = await Promise.all([
      prepareLinkedWorkspace(common(), linked('a'), 'a', signal(), undefined, seed()),
      prepareLinkedWorkspace(common(), linked('b'), 'b', signal(), undefined, seed()),
    ]);
    expect(results).toEqual([head, head]);
    expect(await clones()).toBe(1);
  });

  it('never waits on a later session in the workspace queue: the first in line clones', async () => {
    const serialize = workspaceQueue();
    // The linked session reaches the queue before the session that works in
    // the common checkout itself.
    const linkedFirst = serialize(() =>
      prepareLinkedWorkspace(common(), linked('w'), 'w', signal(), undefined, seed()),
    );
    const primary = serialize(() => cloneRepository(origin, common(), signal()));
    expect(await Promise.all([linkedFirst, primary])).toEqual([head, head]);
    expect(await clones()).toBe(1);
  });

  it('lets another linked session clone when the cloning one is stopped', async () => {
    await writeFile(join(dir, 'hold-first'), '');
    const stopping = new AbortController();
    const first = prepareLinkedWorkspace(
      common(),
      linked('p'),
      'p',
      stopping.signal,
      undefined,
      seed(),
    ).catch((caught: unknown) => caught);
    await expect.poll(clones).toBe(1);
    // This worker finds the clone in progress and waits on it.
    const second = prepareLinkedWorkspace(common(), linked('q'), 'q', signal(), undefined, seed());
    stopping.abort(new Error('session stopped'));
    expect(await first).toBeInstanceOf(Error);
    expect(await second).toBe(head);
    expect(await clones()).toBe(2);
  });

  it('surfaces a failed seed once: later linked sessions fail fast with a clear message', async () => {
    const missing = join(dir, 'missing');
    const first: unknown = await prepareLinkedWorkspace(
      common(),
      linked('x'),
      'x',
      signal(),
      undefined,
      seed(missing),
    ).catch((caught: unknown) => caught);
    // The session that cloned reports the git failure itself.
    expect(first).toBeInstanceOf(GitCommandError);
    const second: unknown = await prepareLinkedWorkspace(
      common(),
      linked('y'),
      'y',
      signal(),
      undefined,
      seed(),
    ).catch((caught: unknown) => caught);
    expect(second).toBeInstanceOf(SharedCheckoutUnavailableError);
    expect(await clones()).toBe(1);
    expect(cloneFailureMessage(origin, second, undefined)).toMatch(
      /^Could not prepare .*: The shared checkout of this sandbox could not be cloned; the session that cloned it first reports why\.$/,
    );
    // A later clone of the checkout that succeeds clears the failure.
    expect(await cloneRepository(origin, common(), signal())).toBe(head);
    expect(
      await prepareLinkedWorkspace(common(), linked('z'), 'z', signal(), undefined, seed()),
    ).toBe(head);
  });
});
