// cloneRepository retries a clone that failed on the network, and only then:
// a stub `git` first on PATH fails the first clones with a chosen standard
// error, then hands over to the real git, which clones a local repository.
import { execFileSync } from 'node:child_process';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GitCommandError } from '../src/git/git-command.js';
import { cloneRepository, transientCloneFailure } from '../src/session/workspace.js';

const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
const originalPath = process.env['PATH'];
let dir: string;
let source: string;

/**
 * Puts a `git` first on PATH that fails the first `failures` clones.
 *
 * @param failures - Clones to fail.
 * @param stderr - What each failed clone writes to standard error.
 */
async function stubGit(failures: number, stderr: string): Promise<void> {
  const bin = join(dir, 'bin');
  execFileSync('mkdir', ['-p', bin]);
  const counter = join(dir, 'clones');
  await writeFile(counter, '');
  await writeFile(
    join(bin, 'git'),
    `#!/bin/sh
for arg in "$@"; do
  if [ "$arg" = clone ]; then
    printf x >> '${counter}'
    if [ "$(wc -c < '${counter}')" -le ${String(failures)} ]; then
      printf '%s\\n' '${stderr.replaceAll("'", '')}' >&2
      exit 128
    fi
  fi
done
exec '${realGit}' "$@"
`,
  );
  await chmod(join(bin, 'git'), 0o755);
  process.env['PATH'] = `${bin}:${originalPath ?? ''}`;
}

/** Clones the stub counted. */
async function clones(): Promise<number> {
  return (await readFile(join(dir, 'clones'), 'utf8')).length;
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'clone-retry-'));
  source = join(dir, 'source');
  const git = (...args: string[]) =>
    execFileSync(realGit, args, {
      cwd: source,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 't',
        GIT_AUTHOR_EMAIL: 't@example.test',
        GIT_COMMITTER_NAME: 't',
        GIT_COMMITTER_EMAIL: 't@example.test',
      },
    });
  execFileSync('mkdir', ['-p', source]);
  git('init', '--quiet', '--initial-branch=main');
  await writeFile(join(source, 'README.md'), 'hello\n');
  git('add', 'README.md');
  git('commit', '--quiet', '-m', 'first');
});

afterEach(async () => {
  process.env['PATH'] = originalPath;
  await rm(dir, { recursive: true, force: true });
});

const RESOLVE =
  "fatal: unable to access 'https://github.example/o/r.git/': Could not resolve host: github.example";

describe('cloneRepository retries', () => {
  it('retries a network failure twice, logging the attempt but never the URL', async () => {
    await stubGit(2, RESOLVE);
    const lines: [string, Record<string, unknown> | undefined][] = [];
    const commit = await cloneRepository(
      `file://${source}`,
      join(dir, 'work'),
      new AbortController().signal,
      [],
      undefined,
      { delaysMs: [5, 5], log: { warn: (msg, fields) => lines.push([msg, fields]) } },
    );
    expect(commit).toMatch(/^[0-9a-f]{40}$/);
    expect(await clones()).toBe(3);
    expect(lines.map(([, fields]) => fields?.['attempt'])).toEqual([2, 3]);
    expect(lines[0]?.[1]).toMatchObject({ attempts: 3, reason: 'Could not resolve host' });
    expect(JSON.stringify(lines)).not.toContain('github.example');
  });

  it('gives up after the third attempt', async () => {
    await stubGit(3, RESOLVE);
    await expect(
      cloneRepository(
        `file://${source}`,
        join(dir, 'work'),
        new AbortController().signal,
        [],
        undefined,
        {
          delaysMs: [5, 5],
        },
      ),
    ).rejects.toBeInstanceOf(GitCommandError);
    expect(await clones()).toBe(3);
  });

  it.each([
    'fatal: unable to access https://h/: SSL certificate problem: self signed certificate',
    "fatal: unable to access 'https://h/': server certificate verification failed",
    "fatal: repository 'https://h/o/r.git/' not found",
    "fatal: Authentication failed for 'https://h/o/r.git/'",
    "fatal: could not read Username for 'https://h': terminal prompts disabled",
    "fatal: unable to access 'https://h/': The requested URL returned error: 403",
  ])('does not retry %s', async (stderr) => {
    await stubGit(1, stderr);
    await expect(
      cloneRepository(
        `file://${source}`,
        join(dir, 'work'),
        new AbortController().signal,
        [],
        undefined,
        {
          delaysMs: [5, 5],
        },
      ),
    ).rejects.toBeInstanceOf(GitCommandError);
    expect(await clones()).toBe(1);
  });

  it('stops waiting when the session is aborted', async () => {
    await stubGit(1, RESOLVE);
    const abort = new AbortController();
    const retries: unknown[] = [];
    // Aborts once the first clone failed and the retry wait begins (the log
    // line comes right before it), not after a fixed time: a slow machine
    // could otherwise abort the first clone before git even started.
    const cloning = cloneRepository(
      `file://${source}`,
      join(dir, 'work'),
      abort.signal,
      [],
      undefined,
      {
        delaysMs: [60_000],
        log: {
          warn: (_msg, fields) => {
            retries.push(fields?.['attempt']);
            abort.abort();
          },
        },
      },
    );
    // The wait's abort, not git's failure: the 60 s wait was cut short.
    await expect(cloning).rejects.toMatchObject({ name: 'AbortError' });
    expect(retries).toEqual([2]);
    expect(await clones()).toBe(1);
  });
});

describe('transientCloneFailure', () => {
  it('recognises connection-level failures only', () => {
    const failure = (stderr: string) => transientCloneFailure(new GitCommandError(stderr, 128));
    expect(
      failure(
        'error: RPC failed; curl 56 GnuTLS recv error (-110): The TLS connection was non-properly terminated.',
      ),
    ).toBe('RPC failed; curl 56');
    expect(
      failure('fatal: unable to access: gnutls_handshake() failed: Error in the pull function.'),
    ).toBe('gnutls_handshake() failed');
    expect(failure('fatal: early EOF')).toBe('early EOF');
    expect(
      failure("fatal: unable to access 'https://h/': The requested URL returned error: 502"),
    ).toBe('The requested URL returned error: 502');
    expect(
      failure('fatal: unable to access: SSL certificate problem: certificate has expired'),
    ).toBeNull();
    expect(failure("fatal: destination path 'x' already exists")).toBeNull();
    expect(transientCloneFailure(new Error('Could not resolve host'))).toBeNull();
  });
});
