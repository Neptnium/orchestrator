import { execFile } from 'node:child_process';
import { addAbortListener } from 'node:events';
import { promisify } from 'node:util';
import { AgentAccountEmailSchema } from '@app/protocol';
import { z } from 'zod';
import { agentEnvironment, AgentProcess } from '../drivers/agent-process.js';
import { JsonLineRpc } from '../drivers/json-line-rpc.js';
import { RUNNER_VERSION } from '../version.js';
import type { AgentLoginConfig } from './agent-login.js';

const execFileAsync = promisify(execFile);
const REQUEST_TIMEOUT_MS = 5_000;

const ClaudeStatusSchema = z.object({
  loggedIn: z.literal(true),
  authMethod: z.enum(['claude.ai', 'oauth_token']),
  email: AgentAccountEmailSchema,
});

const CodexAccountSchema = z.object({
  account: z.object({ type: z.string(), email: AgentAccountEmailSchema.nullish() }).nullish(),
});

/**
 * Reads the current identity from Codex without starting a thread or refreshing tokens.
 * @param command - The Codex executable.
 * @param args - Arguments to start app-server.
 * @param cwd - The account home.
 * @param env - The filtered CLI environment.
 * @param signal - The sign-in deadline or shutdown signal.
 * @returns The ChatGPT email if present.
 */
async function codexEmail(
  command: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
): Promise<string | undefined> {
  const process = new AgentProcess(command, args, cwd, env, 100);
  const { input, output } = process.nodeStreams();
  const rpc = new JsonLineRpc(input, output, {
    onRequest: () => Promise.reject(new Error('Unexpected account lookup request')),
    onNotification: () => undefined,
  });
  try {
    signal.throwIfAborted();
    using _abort = addAbortListener(signal, () => {
      rpc.close();
    });
    await rpc.request(
      'initialize',
      { clientInfo: { name: 'agent-login', version: RUNNER_VERSION } },
      undefined,
      REQUEST_TIMEOUT_MS,
    );
    rpc.notify('initialized', {});
    const { account } = await rpc.request(
      'account/read',
      { refreshToken: false },
      CodexAccountSchema,
      REQUEST_TIMEOUT_MS,
    );
    return account?.type === 'chatgpt' ? (account.email ?? undefined) : undefined;
  } finally {
    rpc.close();
    await process.stop();
  }
}

/**
 * Asks the signed-in CLI for its display identity on the same account volume.
 * The lookup is best-effort. Output and errors can contain private values and stay local.
 * @param config - The sign-in and its account home.
 * @param homeVariable - The vendor's configuration directory variable.
 * @param env - Runner environment, filtered for the CLI.
 * @param signal - The sign-in deadline or shutdown signal.
 * @returns Only a validated email, or undefined when unavailable.
 */
export async function readLoginEmail(
  config: AgentLoginConfig,
  homeVariable: 'CLAUDE_CONFIG_DIR' | 'CODEX_HOME',
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
): Promise<string | undefined> {
  const [command, ...args] =
    config.identityCommand ??
    (config.command !== undefined
      ? []
      : config.agent === 'claude-code'
        ? ['claude', 'auth', 'status']
        : ['codex', 'app-server']);
  if (command === undefined || signal.aborted) return undefined;
  const cliEnv = agentEnvironment(env, { [homeVariable]: config.agentHome });
  try {
    if (config.agent === 'codex')
      return await codexEmail(command, args, config.agentHome, cliEnv, signal);
    const { stdout } = await execFileAsync(command, args, {
      cwd: config.agentHome,
      env: cliEnv,
      timeout: REQUEST_TIMEOUT_MS,
      maxBuffer: 64 * 1024,
      killSignal: 'SIGKILL',
      signal,
    });
    const status = ClaudeStatusSchema.safeParse(JSON.parse(stdout));
    return status.success ? status.data.email : undefined;
  } catch {
    return undefined;
  }
}
