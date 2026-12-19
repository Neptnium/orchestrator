import {
  ensureCommonCheckout,
  SharedCheckoutUnavailableError,
  trackClone,
} from './linked-workspace.js';
import { mkdir, readdir, rename, rm, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { GitCredentialError } from '@app/protocol';
import { GitCommandError, runGit } from '../git/git-command.js';
import { commitOf, DEFAULT_GIT_IDENTITY } from '../git/repository.js';
import type { Logger } from '../log.js';
import { secrets } from '../secrets.js';

/** Maximum duration of a `git clone`. */
export const CLONE_TIMEOUT_MS = 5 * 60 * 1000;

/** Waits before each retry of a clone that failed on the network: two retries. */
export const CLONE_RETRY_DELAYS_MS: readonly number[] = [1_000, 3_000];

/**
 * Network failures a later attempt can get past: DNS, a dropped or refused
 * connection, a TLS session cut short, a 5xx from the host. Matched against
 * git's standard error.
 */
const TRANSIENT_CLONE_FAILURE =
  /Could not resolve host|Connection (?:reset|refused|timed out)|Operation timed out|Failed to connect|early EOF|unexpected disconnect|remote end hung up unexpectedly|RPC failed; curl \d+|SSL_ERROR_SYSCALL|TLS connection was non-properly terminated|gnutls_handshake\(\) failed|The requested URL returned error: 5\d\d/;

/**
 * Failures a retry cannot fix, checked first: a certificate the runner does
 * not trust, refused or missing credentials, a repository that is not there.
 */
const PERMANENT_CLONE_FAILURE =
  /certificate|not found|Authentication failed|could not read (?:Username|Password)|returned error: 4\d\d|HTTP 4\d\d/i;

/**
 * Tells whether a failed clone may succeed if tried again.
 *
 * @param error - What the clone threw.
 * @returns The matched network failure (no URL), or null when it is not one.
 */
export function transientCloneFailure(error: unknown): string | null {
  if (!(error instanceof GitCommandError) || PERMANENT_CLONE_FAILURE.test(error.message)) {
    return null;
  }
  return TRANSIENT_CLONE_FAILURE.exec(error.message)?.[0] ?? null;
}

/** How {@link cloneRepository} retries a clone that failed on the network. */
export interface CloneRetryOptions {
  /** Receives one line per retry (attempt number and the failure, never the URL). */
  log?: Pick<Logger, 'warn'>;
  /** Waits before each retry; {@link CLONE_RETRY_DELAYS_MS} by default. */
  delaysMs?: readonly number[];
}

/**
 * Returns the shared workspace directory of a sandbox.
 *
 * @param dataDir - Runner data directory.
 * @returns `<dataDir>/workspace`.
 */
export function workspaceRoot(dataDir: string): string {
  return join(dataDir, 'workspace');
}

/**
 * Derives the clone directory name from a repository URL, like `git clone`
 * does (`…/Hello-World.git` → `Hello-World`), restricted to safe characters.
 *
 * @param repoUrl - Repository URL.
 * @returns A single path segment; `repo` when nothing usable remains.
 */
export function repoDirName(repoUrl: string): string {
  const path = URL.parse(repoUrl)?.pathname ?? repoUrl;
  const last =
    path
      .split('/')
      .filter((part) => part !== '')
      .pop() ?? '';
  const name = last.replace(/\.git$/, '').replace(/[^A-Za-z0-9._-]/g, '-');
  return name === '' || name === '.' || name === '..' ? 'repo' : name;
}

const DENIAL_HINTS: Readonly<Record<NonNullable<GitCredentialError['reason']>, string>> = {
  connection_missing:
    'no source-control connection serves this repository. Connect its host in Settings → Source control.',
  grant_missing:
    'this organization has no repository grant. Ask an instance admin to authorize it in Settings → Source control.',
  github_app_not_installed:
    'the GitHub App is not installed on this repository. In Settings → Source control, use Add repositories on GitHub.',
};

/**
 * Explains a failed clone using the session's URL and safe parts of Git's stderr.
 * @param repoUrl - The session's repository URL.
 * @param error - The rejected clone's error.
 * @param reason - Structured credential denial, if available.
 * @returns An actionable message without credentials or untrusted remote output.
 */
export function cloneFailureMessage(
  repoUrl: string,
  error: unknown,
  reason: GitCredentialError['reason'],
): string {
  const url = URL.parse(repoUrl);
  if (url !== null) {
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
  }
  const repository = url?.href ?? 'the session repository';
  // A linked session's own error: the cloning session reports the git failure.
  if (error instanceof SharedCheckoutUnavailableError)
    return secrets.redact(`Could not prepare ${repository}: ${error.message}`);
  const stderr = error instanceof GitCommandError ? error.message : '';
  const auth =
    /fatal: (could not read (?:Username|Password) for) '[^'\r\n]*': terminal prompts disabled(?:\r?\n|$)/.exec(
      stderr,
    );
  const missing = /fatal: repository '[^'\r\n]*' not found(?:\r?\n|$)/.test(stderr);
  const rejected = /fatal: Authentication failed for '[^'\r\n]*'(?:\r?\n|$)/.test(stderr);
  // Remote stderr can echo secrets. Keep recognized Git diagnostics and use only the session URL.
  let details: string | null = null;
  if (auth?.[1] !== undefined)
    details = `fatal: ${auth[1]} '${repository}': terminal prompts disabled`;
  else if (missing) details = `fatal: repository '${repository}' not found`;
  else if (rejected) details = `fatal: Authentication failed for '${repository}'`;
  else if (error instanceof GitCommandError && error.code !== null)
    details = `exit ${String(error.code)}`;

  let hint = '.';
  if (reason !== undefined) hint = `: ${DENIAL_HINTS[reason]}`;
  else if (auth !== null || missing || rejected)
    hint =
      '. Check the connection and organization repository grant in Settings → Source control. For GitHub, verify that the App is installed on this repository.';
  return secrets.redact(
    `Could not clone ${repository}${hint}${details === null ? '' : ` (git: ${details})`}`,
  );
}

/**
 * Shallow-clones a repository and returns the checked-out commit.
 *
 * @remarks
 * Runs git without a shell, with `--` before the URL so it can never be
 * read as an option, and without prompts (`GIT_TERMINAL_PROMPT=0`, no
 * askpass): a private repository without a credential fails instead of
 * waiting. `config` is passed with `git -c` for the clone only (the
 * credential helper: the clone has no configuration of its own yet).
 *
 * Git clones into a hidden sibling directory ({@link partialCloneDir}),
 * renamed to the target only once the clone succeeded. So a non-empty
 * target is always a complete clone (of an empty repository too), reused as
 * is after a runner restart; a clone the runner stopped half way (killed,
 * crashed) is left in the hidden directory, removed and done again.
 *
 * @param repoUrl - Repository URL.
 * @param target - Destination directory.
 * @param signal - Aborts the clone (session closed, runner stopping).
 * @param config - Git configuration for the clone command.
 * @param branch - Explicit branch to clone when the snapshot has a fixed default.
 * @param retry - Logger and waits of the retries after a network failure
 *   ({@link transientCloneFailure}); never after a certificate, credential or
 *   not-found failure.
 * @returns The commit of `HEAD`, or null for a repository without commits.
 * @throws GitCommandError when git fails or times out (after the retries of
 *   a network failure); the signal's reason when aborted during a wait.
 */
export async function cloneRepository(
  repoUrl: string,
  target: string,
  signal: AbortSignal,
  config: readonly (readonly [string, string])[] = [],
  branch?: string,
  retry: CloneRetryOptions = {},
): Promise<string | null> {
  return trackClone(target, signal, () => clone(repoUrl, target, signal, config, branch, retry));
}

async function clone(
  repoUrl: string,
  target: string,
  signal: AbortSignal,
  config: readonly (readonly [string, string])[],
  branch: string | undefined,
  retry: CloneRetryOptions,
): Promise<string | null> {
  if (!(await isNonEmptyDir(target))) {
    const partial = partialCloneDir(target);
    const delays = retry.delaysMs ?? CLONE_RETRY_DELAYS_MS;
    // A network failure (the host, DNS, a proxy under load) gets two more tries;
    // anything else, or an abort, fails at once.
    for (let attempt = 1; ; attempt++) {
      await rm(partial, { recursive: true, force: true });
      try {
        await runGit(
          [
            'clone',
            '--quiet',
            '--depth',
            '1',
            ...(branch === undefined ? [] : [`--branch=${branch}`]),
            '--',
            repoUrl,
            partial,
          ],
          {
            cwd: dirname(target),
            signal,
            timeoutMs: CLONE_TIMEOUT_MS,
            config,
          },
        );
        break;
      } catch (error) {
        const reason = transientCloneFailure(error);
        const wait = delays[attempt - 1];
        if (reason === null || wait === undefined || signal.aborted) throw error;
        retry.log?.warn('Clone failed on the network, retrying', {
          attempt: attempt + 1,
          attempts: delays.length + 1,
          reason,
          waitMs: wait,
        });
        await delay(wait, undefined, { signal });
      }
    }
    // Replaces an empty target directory, if any.
    await rename(partial, target);
  }
  return commitOf(target, 'HEAD', signal);
}

/** How a linked session clones its common checkout when it is missing. */
export interface LinkedSeed {
  /** The checkout's repository. */
  repoUrl: string;
  /** Git configuration of the clone (the credential helper). */
  config: readonly (readonly [string, string])[];
  /** Retries of a clone that failed on the network: their logger and waits. */
  retry?: CloneRetryOptions;
}

/**
 * Prepares a session's linked checkout without changing the existing checkout.
 *
 * @param source - Existing checkout used as the worktree's source.
 * @param workdir - Session-owned linked checkout.
 * @param sessionId - Identifies the linked checkout's unborn branch in an empty repository.
 * @param signal - Aborts workspace preparation.
 * @param branch - Configured default branch of this checkout, when fixed.
 * @param seed - How to clone the common checkout when it is missing (after
 *   a reset): the repository, the clone's git configuration and its
 *   retries. Without it, the checkout must exist.
 * @returns The linked checkout and its starting commit.
 * @throws SharedCheckoutUnavailableError when an earlier clone of the common
 *   checkout failed; GitCommandError when this session's clone of it fails.
 */
export async function prepareLinkedWorkspace(
  source: string,
  workdir: string,
  sessionId: string,
  signal: AbortSignal,
  branch?: string,
  seed?: LinkedSeed,
): Promise<string | null> {
  // After a reset the common checkout does not exist: whichever session
  // prepares first clones it (workspace preparation runs one at a time).
  if (seed !== undefined)
    await ensureCommonCheckout(source, () =>
      cloneRepository(seed.repoUrl, source, signal, seed.config, branch, seed.retry),
    );
  const options = { cwd: source, signal, timeoutMs: CLONE_TIMEOUT_MS };
  await mkdir(dirname(workdir), { recursive: true });
  const linked = await stat(join(workdir, '.git')).then(
    (entry) => entry.isFile(),
    (error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    },
  );
  // The clone's default ref is independent of which branch its worktree uses.
  const commit =
    (await commitOf(source, `refs/remotes/origin/${branch ?? 'HEAD'}`, signal)) ??
    (await commitOf(source, 'HEAD', signal));
  if (!linked) {
    // Git 2.39 needs a commit to register a worktree. For an empty clone,
    // use an unreferenced empty commit, then give the worktree an unborn HEAD.
    let start = commit;
    if (start === null) {
      const tree = (await runGit(['mktree'], { ...options, input: '' })).stdout.trim();
      start = (
        await runGit(['commit-tree', tree, '-m', 'Initialize an empty linked worktree'], {
          ...options,
          config: [
            ['user.name', DEFAULT_GIT_IDENTITY.name],
            ['user.email', DEFAULT_GIT_IDENTITY.email],
          ],
        })
      ).stdout.trim();
    }
    await runGit(['worktree', 'add', '--no-checkout', '--detach', '--', workdir, start], options);
  }
  const inWorktree = { ...options, cwd: workdir };
  if (commit === null) {
    await runGit(['symbolic-ref', 'HEAD', `refs/heads/worktree/${sessionId}`], inWorktree);
  } else {
    // This is only called before the session records its workdir and runs Setup.
    await runGit(['reset', '--quiet', '--hard', commit], inWorktree);
  }
  return commit;
}

/**
 * Returns where a clone is made before it is complete: a hidden directory
 * next to its target.
 *
 * @param target - The clone's final directory.
 * @returns `<parent>/.<name>.partial`.
 */
export function partialCloneDir(target: string): string {
  return join(dirname(target), `.${basename(target)}.partial`);
}

/**
 * Tells whether a path is a directory with at least one entry.
 *
 * @param dir - Path to check.
 * @returns False when it does not exist or is empty.
 */
async function isNonEmptyDir(dir: string): Promise<boolean> {
  try {
    return (await readdir(dir)).length > 0;
  } catch {
    return false;
  }
}
