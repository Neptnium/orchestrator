import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Transform, type Writable } from 'node:stream';
import { RepoUrlSchema, SecretRedactor, SecretStream } from '@app/protocol';
import { parseGitCredentialInput } from '../git/credential-broker.js';
import { runGit } from '../git/git-command.js';
import { ask } from './tool-client.js';
import { RUNNER_SOCKET_ENV, SESSION_ID_ENV, TOOL_PROTOCOL_VERSION } from './tool-protocol.js';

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

/**
 * Runs a provider CLI with an ephemeral, repository-scoped read credential.
 * @param cli - Installed GitHub or GitLab client.
 * @param args - Arguments to pass unchanged to the client.
 * @returns The client's exit code, or a failure to obtain its credential.
 */
export async function runProviderCli(cli: ProviderCli, args: string[]): Promise<number> {
  const binary = `/usr/bin/${cli}`;
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !CLI_ENV.test(name)),
  );
  try {
    if (args.length === 1 && ['--version', '--help', 'help', 'version'].includes(args[0] ?? ''))
      return await executeProviderCli(
        binary,
        args,
        env,
        new SecretRedactor(),
        process.stdout,
        process.stderr,
      );
    if (isProviderCliManagementCommand(args)) {
      process.stderr.write(
        `${cli}: the runner supplies temporary credentials. Use the CLI inside a session checkout.\n`,
      );
      return 1;
    }
    const cwd = process.cwd();
    const { stdout } = await runGit(['remote', 'get-url', 'origin'], { cwd });
    const repoUrl = RepoUrlSchema.safeParse(stdout.trim());
    const socket = process.env[RUNNER_SOCKET_ENV];
    const sessionId = process.env[SESSION_ID_ENV];
    if (!repoUrl.success || socket === undefined || sessionId === undefined)
      throw new Error('No session checkout');
    const url = new URL(repoUrl.data);
    if (!staysOnHost(args, url.host)) {
      process.stderr.write(
        `${cli}: the session credential is limited to ${url.host}. Run the command from the intended checkout.\n`,
      );
      return 1;
    }
    const path = url.pathname.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '');
    const repositoryId = (
      await runGit(['config', '--get', 'orch.repositoryId'], { cwd, okCodes: [0, 1] })
    ).stdout.trim();
    const answer = await ask(
      socket,
      {
        v: TOOL_PROTOCOL_VERSION,
        tool: 'git-credential',
        sessionId,
        action: 'get',
        cli: CLI_PROVIDERS[cli],
        input: `protocol=https\nhost=${url.host}\npath=${path}\n`,
        ...(repositoryId === '' ? {} : { repositoryId }),
      },
      { firstMs: 40_000 },
    );
    const { username, password } = parseGitCredentialInput(answer.stdout);
    if (answer.exitCode !== 0 || !password) throw new Error('No CLI credential');
    const config = await mkdtemp(join(tmpdir(), 'provider-cli-'));
    try {
      Object.assign(env, providerCliEnvironment(cli, url.host, path, config, password));
      const redact = new SecretRedactor();
      redact.add(password);
      redact.add(encodeURIComponent(password));
      redact.add(Buffer.from(`${username ?? ''}:${password}`).toString('base64'));
      return await executeProviderCli(binary, args, env, redact, process.stdout, process.stderr);
    } finally {
      await rm(config, { recursive: true, force: true });
    }
  } catch {
    process.stderr.write(
      `${cli}: no usable repository API credential. Run from a checkout authorized for this provider in Settings → Source control.\n`,
    );
    return 1;
  }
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
