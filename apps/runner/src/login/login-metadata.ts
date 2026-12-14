import { execFile } from 'node:child_process';
import { addAbortListener } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import * as acp from '@agentclientprotocol/sdk/unstable';
import {
  AgentAccountEmailSchema,
  type AgentModel,
  type RunnerAgentLoginResult,
} from '@app/protocol';
import { z } from 'zod';
import { agentEnvironment, AgentProcess } from '../drivers/agent-process.js';
import {
  CLAUDE_ACP_COMMAND,
  CLAUDE_CONTAINER_ENV,
  initialClaudeModels,
} from '../drivers/claude-code-driver.js';
import { CODEX_COMMAND, listCodexModels } from '../drivers/codex-driver.js';
import { JsonLineRpc } from '../drivers/json-line-rpc.js';
import { RUNNER_VERSION } from '../version.js';
import type { AgentLoginConfig } from './agent-login.js';

const execFileAsync = promisify(execFile);
const REQUEST_TIMEOUT_MS = 5_000;
const MODEL_LOOKUP_TIMEOUT_MS = 10_000;
const CLIENT_INFO = { name: 'agent-login', version: RUNNER_VERSION };

/** Optional account identity and model catalog reported after a successful CLI sign-in. */
export type LoginMetadata = Omit<
  Extract<RunnerAgentLoginResult, { outcome: 'succeeded' }>,
  'outcome'
>;

const ClaudeStatusSchema = z.object({
  loggedIn: z.literal(true),
  authMethod: z.enum(['claude.ai', 'oauth_token']),
  email: AgentAccountEmailSchema,
});

const CodexAccountSchema = z.object({
  account: z.object({ type: z.string(), email: AgentAccountEmailSchema.nullish() }).nullish(),
});

async function codexMetadata(
  command: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
): Promise<LoginMetadata> {
  const process = new AgentProcess(command, args, cwd, env, 100);
  const { input, output } = process.nodeStreams();
  const rpc = new JsonLineRpc(input, output, {
    onRequest: () => Promise.reject(new Error('Unexpected login metadata request')),
    onNotification: () => undefined,
  });
  try {
    signal.throwIfAborted();
    using _abort = addAbortListener(signal, () => {
      rpc.close();
    });
    await rpc.request('initialize', { clientInfo: CLIENT_INFO }, undefined, REQUEST_TIMEOUT_MS);
    rpc.notify('initialized', {});
    const account = (
      await rpc
        .request('account/read', { refreshToken: false }, CodexAccountSchema, REQUEST_TIMEOUT_MS)
        .catch(() => undefined)
    )?.account;
    const email = account?.type === 'chatgpt' ? account.email : undefined;
    const catalog = await listCodexModels(rpc, null, MODEL_LOOKUP_TIMEOUT_MS).catch(
      () => undefined,
    );
    const models = Array.from(catalog?.values() ?? [], ({ model }) => model);
    return {
      ...(email == null ? {} : { email }),
      ...(models.length === 0 ? {} : { models }),
    };
  } finally {
    rpc.close();
    await process.stop();
  }
}

async function claudeEmail(
  argv: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
): Promise<string | undefined> {
  const [command, ...args] = argv;
  if (command === undefined || signal.aborted) return undefined;
  const { stdout } = await execFileAsync(command, args, {
    cwd,
    env,
    timeout: REQUEST_TIMEOUT_MS,
    maxBuffer: 64 * 1024,
    killSignal: 'SIGKILL',
    signal,
  });
  const status = ClaudeStatusSchema.safeParse(JSON.parse(stdout));
  return status.success ? status.data.email : undefined;
}

async function claudeModels(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
): Promise<AgentModel[]> {
  const [command, ...args] = argv;
  if (command === undefined || signal.aborted) return [];
  const cwd = await mkdtemp(join(tmpdir(), 'agent-login-models-'));
  try {
    const process = new AgentProcess(command, args, cwd, { ...env, ...CLAUDE_CONTAINER_ENV }, 100);
    const { input, output } = process.streams();
    const peer = acp.client({ name: CLIENT_INFO.name }).connect(acp.ndJsonStream(input, output));
    try {
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(MODEL_LOOKUP_TIMEOUT_MS)]);
      deadline.throwIfAborted();
      using _abort = addAbortListener(deadline, () => {
        peer.close();
      });
      await peer.agent.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientInfo: CLIENT_INFO,
      });
      // Open an empty ACP session to read its options. No prompt or project is attached.
      const session = await peer.agent.request<acp.NewSessionResponse>(
        acp.methods.agent.session.new,
        { cwd, mcpServers: [] },
      );
      return initialClaudeModels(session.configOptions ?? []);
    } finally {
      peer.close();
      await process.stop();
    }
  } finally {
    await rm(cwd, { force: true, recursive: true });
  }
}

/**
 * Asks the signed-in CLI for its display identity and models on the same account volume.
 * Optional lookups are bounded. Output and errors can contain private values and stay local.
 * @param config - The sign-in and its account home.
 * @param homeVariable - The vendor's configuration directory variable.
 * @param env - Runner environment, filtered for the CLI.
 * @param signal - The sign-in deadline or shutdown signal.
 * @returns Only validated email and model metadata, when available.
 */
export async function readLoginMetadata(
  config: AgentLoginConfig,
  homeVariable: 'CLAUDE_CONFIG_DIR' | 'CODEX_HOME',
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
): Promise<LoginMetadata> {
  if (signal.aborted) return {};
  const cliEnv = agentEnvironment(env, { [homeVariable]: config.agentHome });
  const useRealCli = config.command === undefined;
  if (config.agent === 'codex') {
    const [command, ...args] =
      config.identityCommand ?? (useRealCli ? [CODEX_COMMAND, 'app-server'] : []);
    return command === undefined
      ? {}
      : await codexMetadata(command, args, config.agentHome, cliEnv, signal).catch(() => ({}));
  }
  const [email, models] = await Promise.all([
    claudeEmail(
      config.identityCommand ?? (useRealCli ? ['claude', 'auth', 'status'] : []),
      config.agentHome,
      cliEnv,
      signal,
    ).catch(() => undefined),
    claudeModels(
      config.modelCommand ?? (useRealCli ? [CLAUDE_ACP_COMMAND] : []),
      cliEnv,
      signal,
    ).catch(() => []),
  ]);
  return {
    ...(email === undefined ? {} : { email }),
    ...(models.length === 0 ? {} : { models }),
  };
}
