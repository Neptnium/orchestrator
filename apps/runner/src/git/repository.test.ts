import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  branchFetchRefspec,
  checkoutSessionBranch,
  configureRepository,
  credentialHelperConfig,
  DEFAULT_GIT_IDENTITY,
  usesCredentialHelper,
} from './repository.js';

const exec = promisify(execFile);
let dir: string;

async function git(...args: string[]): Promise<string> {
  const { stdout } = await exec('git', args, { cwd: dir, env: process.env });
  return stdout;
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'orch-repo-'));
  // Nothing from the machine's configuration (a keychain helper, an identity).
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null');
  await git('init', '--quiet');
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

const REPO = 'https://git.example.com/acme/app.git';

describe('branchFetchRefspec', () => {
  it.each([
    ['ws/elf-run/root', '+refs/heads/ws/elf-run/*:refs/remotes/origin/ws/elf-run/*'],
    ['feature', '+refs/heads/feature*:refs/remotes/origin/feature*'],
  ])('%s → %s', (branch, refspec) => {
    expect(branchFetchRefspec(branch)).toBe(refspec);
  });
});

describe('usesCredentialHelper', () => {
  it.each([
    [REPO, true],
    ['https://git.example.com:8443/acme/app', true],
    ['http://git.example.com/acme/app.git', false],
    ['https://user:pass@git.example.com/acme/app.git', false],
    ['file:///tmp/repo', false],
  ])('%s → %s', (url, expected) => {
    expect(usesCredentialHelper(url)).toBe(expected);
  });
});

describe('configureRepository', () => {
  it('scopes the helper to the repository URL after a reset, and is idempotent', async () => {
    await configureRepository(dir, { repoUrl: REPO, helperCommand: '!helper one' });
    await configureRepository(dir, { repoUrl: REPO, helperCommand: '!helper one' });
    expect(await git('config', '--get-all', `credential.${REPO}.helper`)).toBe('\n!helper one\n');
    expect((await git('config', `credential.${REPO}.useHttpPath`)).trim()).toBe('true');
    // A new tools path replaces the old helper.
    await configureRepository(dir, { repoUrl: REPO, helperCommand: '!helper two' });
    expect(await git('config', '--get-all', `credential.${REPO}.helper`)).toBe('\n!helper two\n');
    const short = REPO.replace(/\.git$/, '');
    expect(await git('config', '--get-all', `credential.${short}.helper`)).toBe('\n!helper two\n');
    expect(credentialHelperConfig(REPO, '!h')).toEqual([
      [`credential.${REPO}.helper`, ''],
      [`credential.${REPO}.helper`, '!h'],
      [`credential.${REPO}.useHttpPath`, 'true'],
      [`credential.${short}.helper`, ''],
      [`credential.${short}.helper`, '!h'],
      [`credential.${short}.useHttpPath`, 'true'],
    ]);
  });

  it('sets the default identity only when none is configured', async () => {
    await configureRepository(dir, { repoUrl: REPO, helperCommand: null });
    expect((await git('config', 'user.name')).trim()).toBe(DEFAULT_GIT_IDENTITY.name);
    expect((await git('config', 'user.email')).trim()).toMatch(/@[a-z]+\.invalid$/);
    // No helper without a helper command.
    await expect(git('config', '--get-all', `credential.${REPO}.helper`)).rejects.toThrow();

    const other = await mkdtemp(join(tmpdir(), 'orch-repo-'));
    try {
      await exec('git', ['init', '--quiet', other]);
      await exec('git', ['config', 'user.name', 'Someone'], { cwd: other });
      await exec('git', ['config', 'user.email', 'someone@example.com'], { cwd: other });
      await configureRepository(other, { repoUrl: REPO, helperCommand: null });
      const { stdout } = await exec('git', ['config', 'user.email'], { cwd: other });
      expect(stdout.trim()).toBe('someone@example.com');
    } finally {
      await rm(other, { recursive: true, force: true });
    }
  });
});

describe('checkoutSessionBranch', () => {
  it('refuses to reuse a cloned branch when a continuation requires a new branch', async () => {
    await git(
      '-c',
      'user.name=T',
      '-c',
      'user.email=t@example.invalid',
      'commit',
      '--quiet',
      '--allow-empty',
      '-m',
      'Base',
    );
    await git('branch', '-M', 'main');
    const head = (await git('rev-parse', 'HEAD')).trim();
    await git('update-ref', 'refs/remotes/origin/main', head);

    await expect(
      checkoutSessionBranch(dir, {
        branch: 'main',
        baseBranch: 'ws/source/root',
        requireNewBranch: true,
      }),
    ).rejects.toThrow('The continuation branch main already exists on the remote');
  });

  it('keeps the remote baseline it was given for a local branch from an interrupted checkout', async () => {
    await git(
      '-c',
      'user.name=T',
      '-c',
      'user.email=t@example.invalid',
      'commit',
      '--quiet',
      '--allow-empty',
      '-m',
      'Base',
    );
    const head = (await git('rev-parse', 'HEAD')).trim();
    await git('branch', 'ws/x/root');
    const result = await checkoutSessionBranch(dir, {
      branch: 'ws/x/root',
      baseBranch: null,
      remoteBaseline: head,
    });
    expect(result).toEqual({
      branch: 'ws/x/root',
      baseBranch: null,
      baseCommit: head,
      remoteHead: head,
    });
    expect((await git('symbolic-ref', '--short', 'HEAD')).trim()).toBe('ws/x/root');
  });
});
