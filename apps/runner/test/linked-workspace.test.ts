// Linked (shared) sessions wait for their sandbox's common checkout: after a
// reset the workspace is empty, and the session that clones it may attach
// after the ones that link to it. Real git on a local repository.
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SharedCheckoutUnavailableError } from '../src/session/linked-workspace.js';
import {
  cloneFailureMessage,
  cloneRepository,
  prepareLinkedWorkspace,
} from '../src/session/workspace.js';

let dir: string;
let origin: string;
let root: string;
let head: string;
const fast = { timeoutMs: 5_000, pollMs: 20 };

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'linked-workspace-'));
  origin = join(dir, 'origin');
  root = join(dir, 'workspace');
  // The runtime creates the workspace root before preparing checkouts.
  await mkdir(root, { recursive: true });
  execFileSync('git', ['init', '--quiet', '--initial-branch=main', origin]);
  const git = (...args: string[]) =>
    execFileSync('git', args, {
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
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const common = () => join(root, 'app');
const linked = (sessionId: string) => join(root, '.sessions', sessionId);

describe('linked workspaces after a reset', () => {
  it('links to the common checkout once the seeding session cloned it', async () => {
    const signal = new AbortController().signal;
    expect(await cloneRepository(origin, common(), signal)).toBe(head);
    expect(
      await prepareLinkedWorkspace(common(), linked('s1'), 's1', signal, undefined, fast),
    ).toBe(head);
    expect((await stat(join(linked('s1'), '.git'))).isFile()).toBe(true);
  });

  it('waits for the seed when the linked session attaches first', async () => {
    const signal = new AbortController().signal;
    const linking = prepareLinkedWorkspace(common(), linked('s2'), 's2', signal, undefined, fast);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const seeding = cloneRepository(origin, common(), signal);
    expect(await Promise.all([linking, seeding])).toEqual([head, head]);
  });

  it('fails clearly when no session clones the common checkout in time', async () => {
    const signal = new AbortController().signal;
    const error: unknown = await prepareLinkedWorkspace(
      common(),
      linked('s3'),
      's3',
      signal,
      undefined,
      { timeoutMs: 100, pollMs: 20 },
    ).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(SharedCheckoutUnavailableError);
    expect((error as SharedCheckoutUnavailableError).reason).toBe('seed_missing');
    expect(cloneFailureMessage(origin, error, undefined)).toMatch(
      /^Could not prepare .*: The shared checkout of this sandbox was not cloned in time/,
    );
  });

  it('surfaces a seed failure once: linked sessions get one clear error, not the git failure', async () => {
    const signal = new AbortController().signal;
    const waiting = [
      prepareLinkedWorkspace(common(), linked('a'), 'a', signal, undefined, fast),
      prepareLinkedWorkspace(common(), linked('b'), 'b', signal, undefined, fast),
    ].map((link) => link.catch((caught: unknown) => caught));
    await new Promise((resolve) => setTimeout(resolve, 50));
    const seed = await cloneRepository(join(dir, 'missing'), common(), signal, [], undefined, {
      delaysMs: [],
    }).catch((caught: unknown) => caught);
    expect(seed).not.toBeInstanceOf(SharedCheckoutUnavailableError);
    for (const error of await Promise.all(waiting)) {
      expect(error).toBeInstanceOf(SharedCheckoutUnavailableError);
      expect((error as SharedCheckoutUnavailableError).reason).toBe('seed_failed');
    }
    // A session that links after the failure is told at once.
    const late: unknown = await prepareLinkedWorkspace(
      common(),
      linked('c'),
      'c',
      signal,
      undefined,
      { timeoutMs: 60_000, pollMs: 20 },
    ).catch((caught: unknown) => caught);
    expect((late as SharedCheckoutUnavailableError).reason).toBe('seed_failed');
    // A later clone that succeeds clears the failure.
    expect(await cloneRepository(origin, common(), signal)).toBe(head);
    expect(await prepareLinkedWorkspace(common(), linked('d'), 'd', signal, undefined, fast)).toBe(
      head,
    );
  });

  it('stops waiting when its session closes', async () => {
    const controller = new AbortController();
    const linking = prepareLinkedWorkspace(
      common(),
      linked('e'),
      'e',
      controller.signal,
      undefined,
      { timeoutMs: 60_000, pollMs: 20 },
    );
    controller.abort(new Error('session closed'));
    await expect(linking).rejects.toThrow('session closed');
  });
});
