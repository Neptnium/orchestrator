import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { repositoryKey, sameRepository, type SessionDetail } from '@app/protocol';

const exec = promisify(execFile);

function remoteRepository(value: string): { url: string; ssh: boolean } {
  const scp = /^(?:[^@/:]+@)?([^/:]+):([^/].+)$/.exec(value);
  if (scp?.[1] !== undefined && scp[2] !== undefined && !value.includes('://')) {
    return { url: `https://${scp[1]}/${scp[2]}`, ssh: true };
  }
  const url = URL.parse(value);
  if (url?.protocol === 'ssh:' && url.hostname && !url.search && !url.hash && !url.password) {
    return { url: `https://${url.hostname}${url.pathname}`, ssh: true };
  }
  return { url: value, ssh: false };
}

/**
 * Fetches one branch through an existing Git remote and switches to it.
 * @param session - Session metadata from the public API.
 * @param remote - Name of the local remote to use.
 * @param cwd - Directory where Git should run.
 * @param env - Process environment for Git, with the API token removed before invocation.
 * @param signal - Optional cancellation signal.
 * @returns The branch and remote used for checkout.
 * @throws Error if the branch, repository, fetch or checkout cannot be used.
 */
export async function checkout(
  session: SessionDetail,
  remote: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<{ branch: string; remote: string }> {
  const { branch, repoUrl } = session;
  const sessionUrl = repoUrl === null ? null : URL.parse(repoUrl);
  if (branch === null || sessionUrl === null || repositoryKey(sessionUrl.href) === null)
    throw new Error('This session has no repository branch.');
  const gitEnv = { ...env };
  delete gitEnv.ORCH_TOKEN;
  const git = async (args: string[], message: string): Promise<string> => {
    try {
      const result = await exec('git', args, { cwd, env: gitEnv, signal });
      return result.stdout.trim();
    } catch {
      signal?.throwIfAborted();
      throw new Error(message);
    }
  };
  if (
    (await git(['rev-parse', '--is-inside-work-tree'], 'Run checkout in a Git working tree.')) !==
    'true'
  ) {
    throw new Error('Run checkout in a Git working tree.');
  }
  const head = `refs/heads/${branch}`;
  const tracking = `refs/remotes/${remote}/${branch}`;
  if (branch.startsWith('-') || remote.startsWith('-') || remote.length === 0) {
    throw new Error('Invalid branch or Git remote name.');
  }
  await git(['check-ref-format', head], 'The session branch is not a valid Git branch.');
  await git(['check-ref-format', tracking], 'Invalid Git remote name.');
  const remoteUrl = await git(
    ['config', '--get', `remote.${remote}.url`],
    'The requested Git remote is not configured.',
  );
  const configured = remoteRepository(remoteUrl);
  // SSH and HTTPS can use different ports for the same repository.
  if (configured.ssh) sessionUrl.port = '';
  if (!sameRepository(sessionUrl.href, configured.url)) {
    throw new Error('The Git remote does not match the session repository.');
  }
  await git(
    ['fetch', '--no-tags', '--no-recurse-submodules', '--', remote, `+${head}:${tracking}`],
    'Could not fetch the session branch. Check that it is pushed and that Git can access the remote.',
  );
  const local = await git(
    ['for-each-ref', '--count=1', '--format=%(refname)', head],
    'Could not inspect local Git branches.',
  );
  const switchArgs =
    local === head
      ? ['switch', '--no-guess', '--', branch]
      : ['switch', '--no-track', '--create', branch, tracking];
  await git(
    switchArgs,
    'Could not switch to the session branch. Check your local changes and worktrees.',
  );
  return { branch, remote };
}
