import {
  APP_DISPLAY_NAME,
  APP_SLUG,
  isSafeGitRefName,
  RepoUrlSchema,
  repositoryKey,
} from '@app/protocol';
import { GIT_NETWORK_TIMEOUT_MS, runGit } from './git-command.js';

/*
 * Git set-up of a session's clone: the credential helper, the commit
 * identity and the session's branch. Every function is idempotent, so the
 * runner can apply it again after a restart.
 */

/**
 * Commit identity a session's clone gets when nothing else names one.
 *
 * @remarks
 * Set in the clone's own configuration only when `git config user.name` (or
 * `user.email`) has no value in any scope, so an identity configured in the
 * image (system or global configuration) or given through git's
 * `GIT_AUTHOR_*` and `GIT_COMMITTER_*` variables wins. The address uses the
 * reserved `.invalid` top-level domain: it can never belong to a real person
 * or account, so a git host attributes the commits to nobody.
 */
export const DEFAULT_GIT_IDENTITY: Readonly<{ name: string; email: string }> = {
  name: `${APP_DISPLAY_NAME} agent`,
  email: `agent@${APP_SLUG}.invalid`,
};

/**
 * Tells whether a session's repository gets the runner's credential helper:
 * an `https` URL with a domain name and no credentials, which has a
 * repository key.
 *
 * @param repoUrl - The session's repository URL.
 * @returns True when git may ask the runner for its credentials.
 */
export function usesCredentialHelper(repoUrl: string): boolean {
  return RepoUrlSchema.safeParse(repoUrl).success && repositoryKey(repoUrl) !== null;
}

function credentialScopes(repoUrl: string): string[] {
  const url = URL.parse(repoUrl);
  if (url === null || repositoryKey(repoUrl) === null) return [`credential.${repoUrl}`];
  const path = url.pathname
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '')
    .replace(/\/+$/, '');
  const short = `${url.origin}${path}`;
  return [...new Set([repoUrl, short, `${short}.git`])].map((address) => `credential.${address}`);
}

/**
 * Git configuration that makes git ask the runner for the credentials of
 * one repository, and of that repository only.
 *
 * @remarks
 * Scoped to the repository's URL with and without `.git`, so a redirect
 * between those spellings can still use the helper. The empty `helper` resets
 * the helpers of the system and global configuration for that URL, so no
 * other helper (a store or a keychain) sees the credential when git calls
 * `store`. `useHttpPath` makes git send the repository's path, without
 * which the runner answers nothing.
 *
 * @param repoUrl - The session's repository URL.
 * @param helperCommand - Value of `credential.helper`, `!`-prefixed shell command.
 * @returns Key and value pairs, in the order git must read them.
 */
export function credentialHelperConfig(repoUrl: string, helperCommand: string): [string, string][] {
  return credentialScopes(repoUrl).flatMap((scope): [string, string][] => [
    [`${scope}.helper`, ''],
    [`${scope}.helper`, helperCommand],
    [`${scope}.useHttpPath`, 'true'],
  ]);
}

/**
 * Writes the credential helper and the default identity into a clone's
 * worktree configuration, so helpers address the agent's own session.
 *
 * @remarks
 * Idempotent: the helper entries are replaced, the identity is set only
 * when none is configured ({@link DEFAULT_GIT_IDENTITY}). Nothing secret is
 * written: the helper is a command, the credential stays in the runner.
 *
 * @param dir - The clone.
 * @param options - Repository URL, helper command (null: no helper) and abort signal.
 * @throws GitCommandError when git fails.
 */
export async function configureRepository(
  dir: string,
  options: {
    repoUrl: string;
    helperCommand: string | null;
    repositoryId?: string;
    signal?: AbortSignal;
  },
): Promise<void> {
  const run = (args: string[], okCodes?: number[]): ReturnType<typeof runGit> =>
    runGit(args, { cwd: dir, signal: options.signal, ...(okCodes ? { okCodes } : {}) });
  if (
    (options.helperCommand !== null || options.repositoryId !== undefined) &&
    usesCredentialHelper(options.repoUrl)
  ) {
    const extension = await run(
      ['config', '--local', '--bool', '--get', 'extensions.worktreeConfig'],
      [0, 1],
    );
    if (extension.stdout.trim() !== 'true') {
      await run(['config', '--local', 'extensions.worktreeConfig', 'true']);
    }
    if (options.repositoryId !== undefined)
      await run(['config', '--worktree', 'orch.repositoryId', options.repositoryId]);
    if (options.helperCommand !== null) {
      const helpers = ['', options.helperCommand];
      for (const scope of credentialScopes(options.repoUrl)) {
        const helperKey = `${scope}.helper`;
        // Exit 1: no value. Rewrite only when the helper changes.
        const current = await run(['config', '--worktree', '--get-all', helperKey], [0, 1]);
        if (current.stdout !== helpers.map((value) => `${value}\n`).join('')) {
          // Exit 5: nothing to unset.
          await run(['config', '--worktree', '--unset-all', helperKey], [0, 5]);
          for (const value of helpers)
            await run(['config', '--worktree', '--add', helperKey, value]);
        }
        await run(['config', '--worktree', `${scope}.useHttpPath`, 'true']);
      }
    }
  }
  for (const [key, value] of [
    ['user.name', DEFAULT_GIT_IDENTITY.name],
    ['user.email', DEFAULT_GIT_IDENTITY.email],
  ] as const) {
    // Exit 1: no value in any scope.
    const current = await run(['config', '--get', key], [0, 1]);
    if (current.code === 1) await run(['config', '--local', key, value]);
  }
}

/** The session's branch once checked out: what `branch.created` reports, and the remote's head. */
export interface CheckedOutBranch {
  /** The session's branch. */
  branch: string;
  /** Branch it starts from, or null for the repository's default. */
  baseBranch: string | null;
  /** Commit it starts from, or null in a repository without commits. */
  baseCommit: string | null;
  /**
   * Head of the branch on the remote when it was taken from there, else
   * null: push detection's baseline, since that head is not a push of the
   * session.
   */
  remoteHead: string | null;
}

/**
 * Returns the fetch refspec that keeps `refs/remotes/origin/<branch>` up to
 * date, as a pattern over the branch's namespace.
 *
 * @remarks
 * A pattern, not the branch itself: git refuses to fetch with a configured
 * refspec whose source does not exist yet, which is the case of a session's
 * branch until its first push. A push updates the remote-tracking branch
 * only when a fetch refspec maps it, and push detection reads that branch.
 * The namespace of `<prefix>/<slug>/root` also covers sibling branches of
 * the same worker.
 *
 * @param branch - The session's branch.
 * @returns The refspec, for example `+refs/heads/ws/elf/*:refs/remotes/origin/ws/elf/*`.
 */
export function branchFetchRefspec(branch: string): string {
  const slash = branch.lastIndexOf('/');
  const pattern = slash === -1 ? `${branch}*` : `${branch.slice(0, slash)}/*`;
  return `+refs/heads/${pattern}:refs/remotes/origin/${pattern}`;
}

/**
 * Creates (or finds) and checks out the session's branch in its clone.
 *
 * @remarks
 * In order: a local branch of that name is checked out as it is (the runner
 * restarted during the attach, or set-up is retried after a failure), and
 * starts at `remoteBaseline` when the remote head was recorded before an
 * interrupted checkout, else where it forks from the base
 * (`origin/<baseBranch>`, or `origin/HEAD`); a branch the remote already has
 * is fetched, its head handed to `onRemoteHead` (which records it) before
 * the local branch exists, and
 * and checked out at its head (the session was attached to a new sandbox);
 * otherwise the branch is created from `refs/remotes/origin/<baseBranch>`
 * (fetched first) or, without a base, from the cloned commit. In every case
 * the branch's upstream is `origin/<branch>`, so `git push` and `git pull`
 * work without arguments, and its namespace is fetched
 * ({@link branchFetchRefspec}). A clone is shallow: fetched branches are too.
 *
 * @param dir - The clone.
 * @param options - Branch, base branch (null: the cloned one), the remote
 *   head recorded by an earlier attempt (`remoteBaseline`), a callback that
 *   records the remote head before the local branch is created
 *   (`onRemoteHead`), and abort signal. A continuation can supply a default
 *   `fallbackBaseBranch` if the origin has no matching source branch.
 * @returns The branch and where it starts.
 * @throws Error when a name is not a safe branch name, or what
 *   `onRemoteHead` throws; GitCommandError when git fails.
 */
export async function checkoutSessionBranch(
  dir: string,
  options: {
    branch: string;
    baseBranch: string | null;
    fallbackBaseBranch?: string | null;
    remoteBaseline?: string | null;
    requireNewBranch?: boolean;
    onRemoteHead?: (head: string) => Promise<void>;
    signal?: AbortSignal;
  },
): Promise<CheckedOutBranch> {
  const { branch, fallbackBaseBranch, signal } = options;
  let { baseBranch } = options;
  const remoteBaseline = options.remoteBaseline ?? null;
  if (
    !isSafeGitRefName(branch) ||
    (baseBranch !== null && !isSafeGitRefName(baseBranch)) ||
    (fallbackBaseBranch != null && !isSafeGitRefName(fallbackBaseBranch))
  ) {
    throw new Error('Refusing an unsafe branch name');
  }
  const run = (
    args: string[],
    extra: { okCodes?: number[]; network?: boolean } = {},
  ): ReturnType<typeof runGit> =>
    runGit(args, {
      cwd: dir,
      signal,
      ...(extra.okCodes ? { okCodes: extra.okCodes } : {}),
      ...(extra.network ? { timeoutMs: GIT_NETWORK_TIMEOUT_MS } : {}),
    });
  const localRef = `refs/heads/${branch}`;
  const trackingRef = `refs/remotes/origin/${branch}`;
  const shallow = (await run(['rev-parse', '--is-shallow-repository'])).stdout.trim() === 'true';
  const depth = shallow ? ['--depth=1'] : [];

  const refspec = branchFetchRefspec(branch);
  const refspecs = await run(['config', '--get-all', 'remote.origin.fetch'], { okCodes: [0, 1] });
  if (!refspecs.stdout.split('\n').includes(refspec)) {
    await run(['config', '--add', 'remote.origin.fetch', refspec]);
  }

  let result: CheckedOutBranch;
  const local = await commitOf(dir, localRef, signal);
  if (local !== null) {
    // A clone of the remote default branch already knows its tracking ref.
    // A continuation that was interrupted after creating its branch has none.
    if (options.requireNewBranch === true && (await commitOf(dir, trackingRef, signal)) !== null) {
      throw new Error(`The continuation branch ${branch} already exists on the remote`);
    }
    if ((await currentBranch(dir, signal)) !== branch) await run(['checkout', '--quiet', branch]);
    if (remoteBaseline !== null) {
      // Taken from the remote by an attempt that stopped before reporting it.
      await setUpstream(run, branch);
      return { branch, baseBranch, baseCommit: remoteBaseline, remoteHead: remoteBaseline };
    }
    const baseRef =
      baseBranch === null ? 'refs/remotes/origin/HEAD' : `refs/remotes/origin/${baseBranch}`;
    // Exit 1: no common ancestor (a shallow clone may not reach it).
    const fork =
      (await commitOf(dir, baseRef, signal)) === null
        ? null
        : await run(['merge-base', localRef, baseRef], { okCodes: [0, 1] });
    const forkCommit = fork?.code === 0 ? fork.stdout.trim() : '';
    result = {
      branch,
      baseBranch,
      baseCommit: forkCommit === '' ? local : forkCommit,
      remoteHead: null,
    };
  } else {
    // Exit 2: the remote has no such branch.
    const remote = await run(['ls-remote', '--exit-code', '--heads', 'origin', localRef], {
      okCodes: [0, 2],
      network: true,
    });
    if (remote.code === 0) {
      if (options.requireNewBranch === true) {
        throw new Error(`The continuation branch ${branch} already exists on the remote`);
      }
      await run(
        ['fetch', '--quiet', '--no-tags', ...depth, 'origin', `+${localRef}:${trackingRef}`],
        {
          network: true,
        },
      );
      const head = await commitOf(dir, trackingRef, signal);
      if (head === null) throw new Error(`The fetched branch ${branch} has no commit`);
      // Recorded before the local branch exists: a retry that finds the
      // local branch still knows the remote head it started from.
      await options.onRemoteHead?.(head);
      await run(['checkout', '--quiet', '--no-track', '-b', branch, head]);
      result = { branch, baseBranch, baseCommit: head, remoteHead: head };
    } else {
      const head = await commitOf(dir, 'HEAD', signal);
      const emptyRemote =
        head === null &&
        (
          await run(['ls-remote', '--exit-code', '--heads', 'origin'], {
            okCodes: [0, 2],
            network: true,
          })
        ).code === 2;
      if (
        !emptyRemote &&
        baseBranch !== null &&
        fallbackBaseBranch !== undefined &&
        baseBranch !== fallbackBaseBranch
      ) {
        const source = await run(
          ['ls-remote', '--exit-code', '--heads', 'origin', `refs/heads/${baseBranch}`],
          {
            okCodes: [0, 2],
            network: true,
          },
        );
        if (source.code === 2) baseBranch = fallbackBaseBranch;
      }
      let start: string | null;
      if (baseBranch !== null && !emptyRemote) {
        const baseRef = `refs/remotes/origin/${baseBranch}`;
        await run(
          [
            'fetch',
            '--quiet',
            '--no-tags',
            ...depth,
            'origin',
            `+refs/heads/${baseBranch}:${baseRef}`,
          ],
          { network: true },
        );
        start = await commitOf(dir, baseRef, signal);
        if (start === null) throw new Error(`The base branch ${baseBranch} has no commit`);
      } else {
        start = head;
      }
      if (start === null) {
        // A repository without commits: the branch is born with its first commit.
        await run(['symbolic-ref', 'HEAD', localRef]);
      } else {
        await run(['checkout', '--quiet', '--no-track', '-b', branch, start]);
      }
      result = { branch, baseBranch, baseCommit: start, remoteHead: null };
    }
  }
  await setUpstream(run, branch);
  return result;
}

/**
 * Makes `origin/<branch>` the upstream of the session's branch.
 *
 * @param run - Runs git in the clone.
 * @param branch - The session's branch.
 */
async function setUpstream(
  run: (args: string[]) => Promise<unknown>,
  branch: string,
): Promise<void> {
  await run(['config', `branch.${branch}.remote`, 'origin']);
  await run(['config', `branch.${branch}.merge`, `refs/heads/${branch}`]);
}

/**
 * Returns the commit a revision names, if any.
 *
 * @param dir - The clone.
 * @param revision - A ref or commit id.
 * @param signal - Aborts the command.
 * @returns The commit id, or null when the revision names no commit.
 * @throws GitCommandError when git fails otherwise.
 */
export async function commitOf(
  dir: string,
  revision: string,
  signal?: AbortSignal,
): Promise<string | null> {
  // Exit 1 (with --quiet): no such revision.
  const result = await runGit(['rev-parse', '--verify', '--quiet', `${revision}^{commit}`], {
    cwd: dir,
    signal,
    okCodes: [0, 1],
  });
  return result.code === 0 ? result.stdout.trim() : null;
}

/**
 * Returns the branch checked out in a clone.
 *
 * @param dir - The clone.
 * @param signal - Aborts the command.
 * @returns The branch name, or null when `HEAD` is detached.
 * @throws GitCommandError when git fails.
 */
export async function currentBranch(dir: string, signal?: AbortSignal): Promise<string | null> {
  // Exit 1 (with -q): HEAD is detached.
  const result = await runGit(['symbolic-ref', '--quiet', '--short', 'HEAD'], {
    cwd: dir,
    signal,
    okCodes: [0, 1],
  });
  return result.code === 0 ? result.stdout.trim() : null;
}
