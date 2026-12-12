import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkoutReviewCommit } from './review-checkout.js';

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
    await checkoutReviewCommit(clone, head);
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
});
