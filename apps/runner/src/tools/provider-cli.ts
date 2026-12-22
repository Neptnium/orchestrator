import { spawn } from 'node:child_process';
import type { Dirent } from 'node:fs';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { Transform, type Writable } from 'node:stream';
import {
  MAX_PULL_REQUEST_BODY_LENGTH,
  RepoUrlSchema,
  SecretRedactor,
  SecretStream,
} from '@app/protocol';
import { parseGitCredentialInput } from '../git/credential-broker.js';
import { runGit } from '../git/git-command.js';
import { classifyCliCommand, type CliCommand } from './provider-cli-writes.js';
import { ask, readStdin } from './tool-client.js';
import {
  parseCliCredentialRefusal,
  PULL_REQUEST_ANSWER_WAIT_MS,
  PULL_REQUEST_RECORD_WAIT_MS,
  RUNNER_SOCKET_ENV,
  SESSION_ID_ENV,
  TOOL_EXIT_USAGE,
  TOOL_PROTOCOL_VERSION,
  type ToolResponse,
} from './tool-protocol.js';

const CLI_PROVIDERS = { gh: 'github', glab: 'gitlab' } as const;
/** Hosting-provider clients available in the sandbox image. */
export type ProviderCli = 'gh' | 'glab';
const CLI_ENV =
  /^(?:GH_|GLAB_|GITLAB_|GITHUB_(?:ENTERPRISE_)?TOKEN$|OAUTH_TOKEN$|CI_JOB_TOKEN$|GIT_TRACE|GIT_CURL_VERBOSE$)/;
const MANAGEMENT_COMMANDS = new Set([
  'auth',
  'config',
  'token',
  'alias',
  'extension',
  'extensions',
]);
const LEADING_VALUE_OPTIONS = new Set(['--repo', '-R', '--host', '--hostname']);

/**
 * Identifies commands that manage provider CLI credentials, settings or extensions.
 * @param args - CLI arguments, excluding the binary name.
 * @returns True when the command itself is reserved by the runner.
 */
export function isProviderCliManagementCommand(args: readonly string[]): boolean {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? '';
    if (arg === '--') return MANAGEMENT_COMMANDS.has(args[index + 1] ?? '');
    if (LEADING_VALUE_OPTIONS.has(arg)) index += 1;
    else if (!arg.startsWith('-')) return MANAGEMENT_COMMANDS.has(arg);
  }
  return false;
}

function staysOnHost(args: readonly string[], host: string): boolean {
  for (const [index, arg] of args.entries()) {
    const url = arg.startsWith('http') ? URL.parse(arg) : null;
    if (url !== null && url.host !== host) return false;
    const [flag, inline] = arg.split('=', 2);
    const value = inline ?? args[index + 1];
    if (flag === '--hostname' && value !== host) return false;
    if ((flag === '--repo' || flag === '-R') && value !== undefined) {
      const target = value.startsWith('http') ? URL.parse(value) : null;
      if (target !== null && target.host !== host) return false;
      const first = value.split('/')[0] ?? '';
      if (target === null && value.split('/').length > 2 && first.includes('.') && first !== host)
        return false;
    }
  }
  return true;
}

/** What the wrapper needs from its process; tests replace it. */
export interface ProviderCliOptions {
  /** The installed CLI. Default `/usr/bin/<cli>`. */
  binary?: string;
  /** Working directory. Default the process's. */
  cwd?: string;
  /** Environment. Default the process's. */
  env?: NodeJS.ProcessEnv;
  /** Standard output. Default the process's. */
  stdout?: Writable;
  /** Standard error. Default the process's. */
  stderr?: Writable;
}

/** One clone the runner prepared for the session. */
export interface SessionCheckout {
  /** Its top-level directory. */
  dir: string;
  /** Its folder name, as the workspace shows it. */
  folder: string;
  /** Host of its `origin`. */
  host: string;
  /** Namespace and name on the host (`owner/repo`, `group/sub/project`). */
  path: string;
  /** Its id in the session's repository list; absent on a legacy checkout. */
  repositoryId: string | null;
}

/** Where the CLI runs, or why it cannot. */
export type CliResolution = { checkout: SessionCheckout } | { error: string };

async function checkoutAt(dir: string): Promise<SessionCheckout | null> {
  try {
    const top = (await runGit(['rev-parse', '--show-toplevel'], { cwd: dir })).stdout.trim();
    const { stdout } = await runGit(['remote', 'get-url', 'origin'], { cwd: top });
    const repoUrl = RepoUrlSchema.safeParse(stdout.trim());
    if (!repoUrl.success) return null;
    const url = new URL(repoUrl.data);
    const repositoryId = (
      await runGit(['config', '--get', 'orch.repositoryId'], { cwd: top, okCodes: [0, 1] })
    ).stdout.trim();
    return {
      dir: top,
      folder: basename(top),
      host: url.host,
      path: url.pathname.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, ''),
      repositoryId: repositoryId === '' ? null : repositoryId,
    };
  } catch {
    return null;
  }
}

/**
 * Finds the session's checkouts around a directory: the one that holds it,
 * and the runner's clones next to it (several repositories are cloned side by
 * side under the workspace root, each with its `orch.repositoryId`).
 *
 * @param cwd - The directory the CLI runs in.
 * @returns The checkout holding `cwd` (null at the workspace root) and every
 *   session checkout found.
 */
export async function sessionCheckouts(
  cwd: string,
): Promise<{ current: SessionCheckout | null; all: SessionCheckout[] }> {
  const current = await checkoutAt(cwd);
  const root = current === null ? cwd : dirname(current.dir);
  const all = current === null ? [] : [current];
  let entries: Dirent[] = [];
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    // An unreadable root has no other checkout.
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const dir = join(root, entry.name);
    if (dir === current?.dir) continue;
    const found = await checkoutAt(dir);
    // Only the runner's clones: their top level is the folder, with an id.
    if (found !== null && found.dir === dir && found.repositoryId !== null) all.push(found);
  }
  return { current, all };
}

/**
 * The value of `--repo` / `-R` before the command's own arguments end.
 * @param args - CLI arguments.
 * @returns The value, or undefined.
 */
function repoOption(args: readonly string[]): string | undefined {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? '';
    if (arg === '--') return undefined;
    if (arg === '--repo' || arg === '-R') return args[index + 1];
    if (arg.startsWith('--repo=')) return arg.slice('--repo='.length);
    if (arg.startsWith('-R') && arg.length > 2) return arg.slice(2);
  }
  return undefined;
}

function sameRepository(value: string, checkout: SessionCheckout): boolean {
  const text = value
    .trim()
    .replace(/\.git$/i, '')
    .replace(/\/+$/, '')
    .toLowerCase();
  const url = /^https?:\/\//.test(text) ? URL.parse(text) : null;
  const named = url === null ? text : `${url.host}/${url.pathname.replace(/^\/+/, '')}`;
  const path = checkout.path.toLowerCase();
  return named === path || named === `${checkout.host.toLowerCase()}/${path}`;
}

function listCheckouts(all: readonly SessionCheckout[]): string {
  return all.map(({ path, folder }) => `${path} (${folder}/)`).join(', ');
}

/**
 * Picks the repository a CLI command is for: the one `--repo` names when it
 * is a session repository, else the checkout holding the current directory,
 * else the session's only checkout; otherwise an error that lists them.
 *
 * @param cli - Provider CLI.
 * @param args - Its arguments.
 * @param cwd - Its working directory.
 * @returns The checkout, or the message to print.
 */
export async function resolveCliRepository(
  cli: ProviderCli,
  args: readonly string[],
  cwd: string,
): Promise<CliResolution> {
  const { current, all } = await sessionCheckouts(cwd);
  const named = repoOption(args);
  if (named !== undefined) {
    const found = all.find((checkout) => sameRepository(named, checkout));
    if (found !== undefined) return { checkout: found };
    return {
      error:
        `${cli}: ${named} is not one of this session's repositories, so it has no credential for it` +
        (all.length === 0 ? '.' : ` (this session has ${listCheckouts(all)}).`) +
        ' For a public repository, read it without a credential (for example' +
        ` ${publicApiExample(cli)}) or write its full URL in your reply.`,
    };
  }
  if (current !== null) return { checkout: current };
  if (all.length === 1 && all[0] !== undefined) return { checkout: all[0] };
  if (all.length === 0) {
    return {
      error: `${cli}: this session has no repository checkout here, so ${cli} has no credential. Run it inside a repository the session cloned.`,
    };
  }
  return {
    error: `${cli}: not inside a repository. This session has ${listCheckouts(all)}: pass --repo <${cli === 'gh' ? 'owner/repo' : 'group/project'}> or cd into one.`,
  };
}

function publicApiExample(cli: ProviderCli): string {
  return cli === 'gh'
    ? 'curl https://api.github.com/repos/<owner>/<repo>/issues/<number>'
    : 'curl https://gitlab.com/api/v4/projects/<group>%2F<project>/issues/<iid>';
}

/**
 * The message for a credential the runner could not get, by the server's
 * refusal code and reason ({@link parseCliCredentialRefusal}).
 *
 * @param cli - Provider CLI.
 * @param checkout - The repository asked for.
 * @param stderr - What the runner answered on standard error.
 * @returns One line, without secret.
 */
export function cliCredentialProblem(
  cli: ProviderCli,
  checkout: SessionCheckout,
  stderr: string,
): string {
  const repository = `${checkout.host}/${checkout.path}`;
  const refusal = parseCliCredentialRefusal(stderr);
  if (refusal === null) {
    return `${cli}: the runner gave no credential for ${repository}: it is not one of this session's repositories, or the session is not running.`;
  }
  const tag = refusal.reason === undefined ? refusal.code : `${refusal.code}, ${refusal.reason}`;
  const settings = 'Settings › Source control';
  switch (refusal.reason ?? refusal.code) {
    case 'connection_missing':
    case 'not_configured':
      return `${cli}: No source control connection serves ${repository} (${tag}). An administrator connects it in ${settings}. For a public repository, read it without a credential (for example ${publicApiExample(cli)}) or write its full URL in your reply.`;
    case 'grant_missing':
      return `${cli}: ${repository} is not granted to this project's organization (${tag}): an administrator grants it in ${settings}.`;
    case 'github_app_not_installed':
      return `${cli}: the GitHub App is not installed on ${repository} (${tag}): install it on the repository from ${settings}.`;
    case 'repository_unavailable':
      return `${cli}: the connection cannot reach ${repository} (${tag}): it is not installed on this repository or lost access to it.`;
    case 'rate_limited':
    case 'host_unavailable':
      return `${cli}: the git host did not give a credential for ${repository} now (${tag}). Try again in a minute.`;
    default:
      return `${cli}: the server refused a credential for ${repository} (${tag}).`;
  }
}

/**
 * Runs a provider CLI with an ephemeral, repository-scoped read credential.
 *
 * @remarks
 * The repository is {@link resolveCliRepository}'s; the credential is asked
 * for that one repository, for this command only, read access.
 *
 * @param cli - Installed GitHub or GitLab client.
 * @param args - Arguments to pass unchanged to the client.
 * @param options - Process dependencies (tests).
 * @returns The client's exit code, or 1 with the reason on standard error.
 */
export async function runProviderCli(
  cli: ProviderCli,
  args: string[],
  options: ProviderCliOptions = {},
): Promise<number> {
  const binary = options.binary ?? `/usr/bin/${cli}`;
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  const source = options.env ?? process.env;
  const env = Object.fromEntries(Object.entries(source).filter(([name]) => !CLI_ENV.test(name)));
  const fail = (message: string): number => {
    stderr.write(`${message}\n`);
    return 1;
  };
  if (args.length === 1 && ['--version', '--help', 'help', 'version'].includes(args[0] ?? ''))
    return executeProviderCli(binary, args, env, new SecretRedactor(), stdout, stderr);
  if (isProviderCliManagementCommand(args)) {
    return fail(
      `${cli}: the runner supplies temporary credentials. Use the CLI inside a session checkout.`,
    );
  }
  const socket = source[RUNNER_SOCKET_ENV];
  const sessionId = source[SESSION_ID_ENV];
  if (socket === undefined || sessionId === undefined) {
    return fail(
      `${cli}: not running in a session (${SESSION_ID_ENV} and ${RUNNER_SOCKET_ENV} are not set).`,
    );
  }
  const command = classifyCliCommand(cli, args);
  if (command.kind === 'refuse') return fail(command.message);
  if (command.kind !== 'pass') {
    return throughApp(cli, command, { socket, sessionId, cwd: options.cwd, stdout, stderr });
  }
  const resolved = await resolveCliRepository(cli, args, options.cwd ?? process.cwd());
  if ('error' in resolved) return fail(resolved.error);
  const { checkout } = resolved;
  if (!staysOnHost(args, checkout.host)) {
    return fail(
      `${cli}: the session credential is limited to ${checkout.host}. Run the command from the intended checkout.`,
    );
  }
  let answer: ToolResponse;
  try {
    answer = await ask(
      socket,
      {
        v: TOOL_PROTOCOL_VERSION,
        tool: 'git-credential',
        sessionId,
        action: 'get',
        cli: CLI_PROVIDERS[cli],
        input: `protocol=https\nhost=${checkout.host}\npath=${checkout.path}\n`,
        ...(checkout.repositoryId === null ? {} : { repositoryId: checkout.repositoryId }),
      },
      { firstMs: 40_000 },
    );
  } catch (error) {
    return fail(
      `${cli}: no answer from the runner (${error instanceof Error ? error.message : String(error)}).`,
    );
  }
  const { username, password } = parseGitCredentialInput(answer.stdout);
  if (answer.exitCode !== 0 || !password)
    return fail(cliCredentialProblem(cli, checkout, answer.stderr));
  const config = await mkdtemp(join(tmpdir(), 'provider-cli-'));
  try {
    Object.assign(env, providerCliEnvironment(cli, checkout.host, checkout.path, config, password));
    const redact = new SecretRedactor();
    redact.add(password);
    redact.add(encodeURIComponent(password));
    redact.add(Buffer.from(`${username ?? ''}:${password}`).toString('base64'));
    return await executeProviderCli(binary, args, env, redact, stdout, stderr);
  } finally {
    await rm(config, { recursive: true, force: true });
  }
}

/**
 * Opens or changes the session's pull request through the app's flow, for
 * `gh pr create`, `gh pr edit`, `gh pr ready`, `glab mr create` and
 * `glab mr update` ({@link classifyCliCommand}): the request `orch-pr`
 * sends, or its edit. Prints the pull request's URL on standard output, as
 * the CLI does, and the app's other lines on standard error.
 *
 * @param cli - Provider CLI.
 * @param command - The mapped command.
 * @param io - Tool socket, session, working directory and output streams.
 * @returns The exit code the runner chose, 1 when it did not answer, 2 for
 *   an unreadable description file.
 */
async function throughApp(
  cli: ProviderCli,
  command: Extract<CliCommand, { kind: 'create' | 'edit' }>,
  io: {
    socket: string;
    sessionId: string;
    cwd: string | undefined;
    stdout: Writable;
    stderr: Writable;
  },
): Promise<number> {
  let body: string | undefined;
  if (command.body !== undefined) {
    if ('text' in command.body) body = command.body.text;
    else {
      const file = command.body.file;
      try {
        body =
          file === '-'
            ? await readStdin(MAX_PULL_REQUEST_BODY_LENGTH * 4)
            : await readFile(resolve(io.cwd ?? process.cwd(), file), 'utf8');
      } catch (error) {
        io.stderr.write(
          `${cli}: cannot read ${file}: ${error instanceof Error ? error.message : String(error)}\n`,
        );
        return TOOL_EXIT_USAGE;
      }
    }
  }
  let answer: ToolResponse;
  try {
    answer = await ask(
      io.socket,
      command.kind === 'create'
        ? {
            v: TOOL_PROTOCOL_VERSION,
            tool: 'pull-request',
            sessionId: io.sessionId,
            title: command.title,
            body: body ?? '',
            draft: command.draft,
          }
        : {
            v: TOOL_PROTOCOL_VERSION,
            tool: 'pull-request-edit',
            sessionId: io.sessionId,
            ...(command.number === undefined ? {} : { number: command.number }),
            ...(command.url === undefined ? {} : { url: command.url }),
            ...(command.repository === undefined ? {} : { repository: command.repository }),
            ...(command.title === undefined ? {} : { title: command.title }),
            ...(body === undefined ? {} : { body }),
            ...(command.draft === undefined ? {} : { draft: command.draft }),
          },
      command.kind === 'create'
        ? { firstMs: PULL_REQUEST_RECORD_WAIT_MS, afterProgressMs: PULL_REQUEST_ANSWER_WAIT_MS }
        : { firstMs: PULL_REQUEST_ANSWER_WAIT_MS },
    );
  } catch (error) {
    io.stderr.write(
      `${cli}: no answer from the runner (${error instanceof Error ? error.message : String(error)}).\n`,
    );
    return 1;
  }
  const lines = answer.stdout.split('\n').filter((line) => line !== '');
  const urls = lines.filter((line) => /^https?:\/\//.test(line));
  if (urls.length === 0) io.stdout.write(answer.stdout);
  else {
    const rest = lines.filter((line) => !urls.includes(line));
    if (rest.length > 0) io.stderr.write(`${rest.join('\n')}\n`);
    io.stdout.write(`${urls.join('\n')}\n`);
  }
  io.stderr.write(answer.stderr);
  return answer.exitCode;
}

/**
 * Builds the ephemeral environment of one provider CLI process.
 * @param cli - Provider CLI.
 * @param host - Validated repository host.
 * @param path - Repository namespace and name.
 * @param config - Private temporary configuration directory.
 * @param token - Read-only scoped token.
 * @returns Child-only auth, host and configuration variables.
 */
export function providerCliEnvironment(
  cli: ProviderCli,
  host: string,
  path: string,
  config: string,
  token: string,
): Record<string, string> {
  if (cli === 'glab')
    return {
      GITLAB_HOST: host,
      GITLAB_REPO: `https://${host}/${path}`,
      GITLAB_TOKEN: token,
      GLAB_CONFIG_DIR: config,
      XDG_CONFIG_HOME: config,
      GLAB_CHECK_UPDATE: 'false',
      NO_PROMPT: '1',
    };
  const cloud = host === 'github.com' || host.endsWith('.ghe.com') || host === 'github.localhost';
  return {
    GH_HOST: host,
    GH_REPO: `${host}/${path}`,
    GH_CONFIG_DIR: config,
    GH_PROMPT_DISABLED: '1',
    GH_NO_UPDATE_NOTIFIER: '1',
    [cloud ? 'GH_TOKEN' : 'GH_ENTERPRISE_TOKEN']: token,
  };
}

/**
 * Starts a provider CLI and redacts its output as it streams, including split secrets.
 * @param binary - The installed CLI's absolute path.
 * @param args - CLI arguments.
 * @param env - This child's environment.
 * @param redact - Secrets to remove from output.
 * @param stdout - Destination of standard output.
 * @param stderr - Destination of diagnostics.
 * @returns The child exit code.
 */
export function executeProviderCli(
  binary: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  redact: SecretRedactor,
  stdout: Writable,
  stderr: Writable,
): Promise<number> {
  const child = spawn(binary, args, { env, stdio: ['inherit', 'pipe', 'pipe'] });
  for (const [source, sink] of [
    [child.stdout, stdout],
    [child.stderr, stderr],
  ] as const) {
    const stream = new SecretStream(redact);
    source
      .setEncoding('latin1')
      .pipe(
        new Transform({
          decodeStrings: false,
          transform(chunk: string, _encoding, done) {
            done(null, Buffer.from(stream.push(chunk), 'latin1'));
          },
          flush(done) {
            done(null, Buffer.from(stream.end(), 'latin1'));
          },
        }),
      )
      .pipe(sink, { end: false });
  }
  return new Promise((resolve) => {
    child.once('error', (error: NodeJS.ErrnoException) => {
      const detail = error.code === 'ENOENT' ? 'binary not found' : (error.code ?? 'spawn failed');
      stderr.write(`Could not start ${binary}: ${detail}.\n`);
      resolve(1);
    });
    child.once('close', (code) => {
      resolve(code ?? 1);
    });
  });
}
