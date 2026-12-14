import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  checkoutReviewCommit,
  MAX_REVIEW_DEEPEN_STEPS,
  REVIEW_DEEPEN_STEP,
} from './review-checkout.js';

const exec = promisify(execFile);
let root: string;

// Runs git for the fixtures, with an identity of its own.
async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await exec('git', args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  });
  return stdout.trim();
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'orch-review-checkout-'));
  // Nothing from the machine's configuration.
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null');
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

// An origin with a pull request branch one commit ahead of main's first
// commit, main moved on since, and a clone of it as the runner makes one
// (main only, one commit deep).
async function makeClone(): Promise<{ clone: string; base: string; head: string }> {
  const origin = join(root, 'origin.git');
  const seed = join(root, 'seed');
  await git(root, 'init', '--quiet', '--bare', '--initial-branch=main', origin);
  await git(root, 'init', '--quiet', '--initial-branch=main', seed);
  await git(seed, 'commit', '--quiet', '--allow-empty', '-m', 'Initial commit');
  const base = await git(seed, 'rev-parse', 'HEAD');
  await git(seed, 'checkout', '--quiet', '-b', 'feature');
  await git(seed, 'commit', '--quiet', '--allow-empty', '-m', 'The change');
  const head = await git(seed, 'rev-parse', 'HEAD');
  await git(seed, 'checkout', '--quiet', 'main');
  await git(seed, 'commit', '--quiet', '--allow-empty', '-m', 'Main moves on');
  await git(seed, 'push', '--quiet', origin, 'main', 'feature');
  const clone = join(root, 'clone');
  // file://: git ignores --depth for a plain path.
  await git(root, 'clone', '--quiet', '--depth', '1', `file://${origin}`, clone);
  return { clone, base, head };
}

// A fast-import commit on `branch` (from mark `from`, unless it is the first)
// that writes one file.
function importedCommit(branch: string, mark: number, from: number | null, file: string): string {
  const message = `Write ${file}\n`;
  return [
    `commit refs/heads/${branch}`,
    `mark :${String(mark)}`,
    `committer Test <test@example.com> ${String(1_700_000_000 + mark)} +0000`,
    `data ${String(Buffer.byteLength(message))}`,
    message,
    ...(from === null ? [] : [`from :${String(from)}`]),
    `M 644 inline ${file}`,
    `data ${String(Buffer.byteLength(mark.toString()))}`,
    mark.toString(),
    '',
  ].join('\n');
}

// An origin whose main has `history` commits before the fork point (so a
// merge base found by deepening leaves the clone shallow), a pull request
// branch `long` commits ahead of the fork point (one `change-<n>.txt` each),
// main moved on by 3 commits since, and a clone of it as the runner makes one
// (main only, one commit deep). One fast-import: no process per commit.
async function makeLongPullRequestClone(
  history: number,
  long: number,
): Promise<{ clone: string; base: string; head: string }> {
  const origin = join(root, 'origin.git');
  await git(root, 'init', '--quiet', '--bare', '--initial-branch=main', origin);
  const commits: string[] = [];
  for (let mark = 1; mark <= history; mark++) {
    commits.push(importedCommit('main', mark, mark === 1 ? null : mark - 1, 'history.txt'));
  }
  for (let n = 1; n <= long; n++) {
    commits.push(
      importedCommit('feature', history + n, history + n - 1, `change-${String(n)}.txt`),
    );
  }
  const after = history + long;
  for (let n = 1; n <= 3; n++) {
    commits.push(
      importedCommit('main', after + n, n === 1 ? history : after + n - 1, `main-${String(n)}.txt`),
    );
  }
  const imported = exec('git', ['fast-import', '--quiet'], { cwd: origin });
  imported.child.stdin?.end(commits.join('\n'));
  await imported;
  const clone = join(root, 'clone');
  await git(root, 'clone', '--quiet', '--depth', '1', `file://${origin}`, clone);
  return {
    clone,
    base: await git(origin, 'rev-parse', `main~3`),
    head: await git(origin, 'rev-parse', 'feature'),
  };
}

// The command line of every git process the trace2 files show started,
// by git itself or by another git process.
async function startedGitCommands(traces: string): Promise<string[][]> {
  const commands: string[][] = [];
  for (const name of await readdir(traces)) {
    for (const line of (await readFile(join(traces, name), 'utf8')).split('\n')) {
      if (line === '') continue;
      const event = JSON.parse(line) as { event: string; argv?: string[] };
      if ((event.event === 'start' || event.event === 'child_start') && event.argv) {
        commands.push(event.argv);
      }
    }
  }
  return commands;
}

describe('checkoutReviewCommit', () => {
  it('checks out the commit with its merge base and leaves no git maintenance running in the clone', async () => {
    const { clone, base, head } = await makeClone();
    // Git writes one trace file per process, the ones it starts included.
    const traces = join(root, 'trace2');
    await mkdir(traces);
    vi.stubEnv('GIT_TRACE2_EVENT', traces);
    await checkoutReviewCommit(clone, head, `file://${join(root, 'origin.git')}`);
    const commands = await startedGitCommands(traces);
    expect(commands.some((argv) => argv.includes('fetch'))).toBe(true);
    // A fetch starts `git maintenance run --auto`, detached by default
    // (`maintenance.autoDetach`): it outlives the checkout, repacks and
    // rewrites .git/shallow under the next git command, whose fetch then
    // fails ("shallow file has changed since we read it").
    expect(commands.filter((argv) => argv.includes('maintenance') || argv.includes('gc'))).toEqual(
      [],
    );
    expect(await git(clone, 'rev-parse', 'HEAD')).toBe(head);
    expect(await git(clone, 'merge-base', 'origin/main', 'HEAD')).toBe(base);
  });

  it('finds the merge base of a long pull request by deepening, without fetching the whole history', async () => {
    // The merge base is 61 commits below the pull request's head and 4 below
    // main's: deeper than the first fetch on both sides.
    const { clone, base, head } = await makeLongPullRequestClone(100, 60);
    const traces = join(root, 'trace2');
    await mkdir(traces);
    vi.stubEnv('GIT_TRACE2_EVENT', traces);
    await checkoutReviewCommit(clone, head, `file://${join(root, 'origin.git')}`);
    const fetches = (await startedGitCommands(traces)).filter((argv) => argv.includes('fetch'));
    const deepens = fetches.filter((argv) =>
      argv.includes(`--deepen=${String(REVIEW_DEEPEN_STEP)}`),
    );
    expect(deepens.length).toBeGreaterThan(0);
    expect(deepens.length).toBeLessThanOrEqual(MAX_REVIEW_DEEPEN_STEPS);
    expect(fetches.filter((argv) => argv.includes('--unshallow'))).toEqual([]);
    // History older than what the diff needs stays on the remote.
    expect(await git(clone, 'rev-parse', '--is-shallow-repository')).toBe('true');
    expect(await git(clone, 'rev-parse', 'HEAD')).toBe(head);
    expect(await git(clone, 'merge-base', 'origin/main', 'HEAD')).toBe(base);
    // The pull request's change: its 60 files, none of main's later ones.
    const files = (await git(clone, 'diff', '--name-only', 'origin/main...HEAD')).split('\n');
    expect(files.sort()).toEqual(
      Array.from({ length: 60 }, (_, n) => `change-${String(n + 1)}.txt`).sort(),
    );
    expect((await git(clone, 'log', '--oneline', 'origin/main..HEAD')).split('\n')).toHaveLength(
      60,
    );
  });

  it('refuses to fetch when origin has been changed to another repository', async () => {
    const { clone, head } = await makeClone();
    await git(clone, 'remote', 'set-url', 'origin', 'https://other.example/repository.git');
    await expect(
      checkoutReviewCommit(clone, head, `file://${join(root, 'origin.git')}`),
    ).rejects.toThrow('Review checkout remote differs from the session repository');
    expect(await git(clone, 'rev-parse', 'HEAD')).not.toBe(head);
  });
});
