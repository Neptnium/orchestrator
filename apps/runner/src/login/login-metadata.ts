import { execFile } from 'node:child_process';
import { addAbortListener } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import * as acp from '@agentclientprotocol/sdk/unstable';
import {
  AGENT_EFFORTS,
  AgentAccountEmailSchema,
  AgentModelSchema,
  DEFAULT_SETTING_LABEL,
  MAX_AGENT_MODELS,
  type AgentModel,
  type RunnerAgentLoginResult,
} from '@app/protocol';
import { z } from 'zod';
import { agentEnvironment, AgentProcess } from '../drivers/agent-process.js';
import {
  CLAUDE_ACP_COMMAND,
  CLAUDE_CONTAINER_ENV,
  claudeModelName,
  CLAUDE_ROW_EFFORTS_CAPABILITY,
  probeClaudeModels,
  secondaryClaudeModel,
} from '../drivers/claude-code-driver.js';
import { CODEX_COMMAND, listCodexModels } from '../drivers/codex-driver.js';
import { JsonLineRpc } from '../drivers/json-line-rpc.js';
import { RUNNER_VERSION } from '../version.js';
import type { AgentLoginConfig } from './agent-login.js';
import { CLAUDE_KNOWN_MODELS_METHOD, knownClaudeModels } from './claude-known-models.js';

const execFileAsync = promisify(execFile);
const REQUEST_TIMEOUT_MS = 5_000;
const MODEL_LOOKUP_TIMEOUT_MS = 10_000;

/**
 * How long Claude Code has to name the versions outside its picker.
 *
 * @remarks
 * Two starts of Claude Code inside the adapter at most. Past it, the account
 * keeps its main list and "More models" stays as it was: a model probe adds
 * this time to its own deadline, so that the extra never costs it the list.
 */
export const CLAUDE_MORE_MODELS_TIMEOUT_MS = 12_000;

/** Says, without any CLI output, that an optional lookup gave nothing. */
export type LoginMetadataWarning = (message: string) => void;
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

/** The CLI explicitly reported that the account is signed out. */
export class ProbeSignedOut extends Error {}

const CodexAccountSchema = z.object({
  account: z.object({ type: z.string(), email: AgentAccountEmailSchema.nullish() }).nullish(),
});

async function codexMetadata(
  command: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
  requireAccount = false,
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
    const accountResult = await rpc
      .request('account/read', { refreshToken: false }, CodexAccountSchema, REQUEST_TIMEOUT_MS)
      .catch((error: unknown) => {
        if (requireAccount) throw error;
        return undefined;
      });
    const account = accountResult?.account;
    if (requireAccount && account?.type !== 'chatgpt') throw new ProbeSignedOut();
    const email = account?.type === 'chatgpt' ? account.email : undefined;
    const catalog = await listCodexModels(rpc, null, MODEL_LOOKUP_TIMEOUT_MS).catch(
      (error: unknown) => {
        if (requireAccount) throw error;
        return undefined;
      },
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

/**
 * Reads Claude Code's models from a new, empty ACP session.
 *
 * @remarks
 * A refresh (`everyRow`) then selects each row in that session, for its fast
 * mode and Ultracode, within the same time: past it the rows read so far are
 * returned, and the catalog keeps what it knew of the others. A sign-in never
 * does: its success is reported on the time it always took, the account stays
 * due for a refresh, and the picker offers the driver's table meanwhile.
 *
 * @param argv - The adapter's command.
 * @param env - Environment of the CLI, with the account home.
 * @param signal - The sign-in or probe deadline.
 * @param everyRow - Select every row for its options (a refresh).
 * @returns The rows, empty when the adapter gave none.
 * @throws When the session does not open in time.
 */
async function claudeModels(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
  everyRow: boolean,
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
        // Each model row then names its effort levels.
        clientCapabilities: { _meta: CLAUDE_ROW_EFFORTS_CAPABILITY },
        clientInfo: CLIENT_INFO,
      });
      // Open an empty ACP session to read its options. No prompt or project is attached.
      const session = await peer.agent.request<acp.NewSessionResponse>(
        acp.methods.agent.session.new,
        { cwd, mcpServers: [] },
      );
      // The deadline closes the connection: a selection on its way is then
      // refused, and the rows read before it are what the probe reports.
      return await probeClaudeModels(
        session.configOptions ?? [],
        async (configId, value) =>
          (
            await peer.agent.request<acp.SetSessionConfigOptionResponse>(
              acp.methods.agent.session.setConfigOption,
              { sessionId: session.sessionId, configId, value },
            )
          ).configOptions,
        everyRow ? deadline : AbortSignal.abort(),
      );
    } finally {
      peer.close();
      await process.stop();
    }
  } finally {
    await rm(cwd, { force: true, recursive: true });
  }
}

/**
 * The versions Claude Code knows outside its picker, for "More models".
 *
 * @remarks
 * Asked through the adapter's own request (see
 * {@link CLAUDE_KNOWN_MODELS_METHOD}), in a process of its own that has
 * stopped before the next one starts: Claude Code answers from its own
 * catalog, with the credentials of the account home it was given. Optional:
 * an older adapter, a refusal or a timeout gives no answer (null) and a warning.
 *
 * @param argv - The adapter's command.
 * @param env - Environment of the CLI, with the account home.
 * @param signal - The sign-in or probe deadline.
 * @param warn - Told when the lookup gave nothing.
 * @returns The entries, `featured: false`; empty when Claude Code named none,
 * which is an answer; null when it could not be asked, which is not one.
 */
async function moreClaudeModels(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
  warn: LoginMetadataWarning | undefined,
): Promise<AgentModel[] | null> {
  const [command, ...args] = argv;
  if (command === undefined || signal.aborted) return null;
  const cwd = await mkdtemp(join(tmpdir(), 'agent-login-models-'));
  try {
    const process = new AgentProcess(command, args, cwd, { ...env, ...CLAUDE_CONTAINER_ENV }, 100);
    const { input, output } = process.streams();
    const peer = acp.client({ name: CLIENT_INFO.name }).connect(acp.ndJsonStream(input, output));
    try {
      const deadline = AbortSignal.any([
        signal,
        AbortSignal.timeout(CLAUDE_MORE_MODELS_TIMEOUT_MS),
      ]);
      deadline.throwIfAborted();
      const lookup = async (): Promise<AgentModel[]> => {
        await peer.agent.request(acp.methods.agent.initialize, {
          protocolVersion: acp.PROTOCOL_VERSION,
          clientInfo: CLIENT_INFO,
        });
        const known = await knownClaudeModels((candidates) =>
          peer.agent.request(
            CLAUDE_KNOWN_MODELS_METHOD,
            candidates === null ? {} : { candidateModels: [...candidates] },
          ),
        );
        return known.flatMap(({ id, name }) => secondaryClaudeModel(id, name) ?? []);
      };
      return await new Promise<AgentModel[]>((resolve, reject) => {
        const stop = addAbortListener(deadline, () => {
          peer.close();
          reject(new Error('Claude model lookup timed out'));
        });
        void lookup()
          .then(resolve, reject)
          .finally(() => {
            stop[Symbol.dispose]();
          });
      });
    } finally {
      peer.close();
      await process.stop();
    }
  } catch {
    // The reason can quote CLI output, which stays in the sandbox.
    warn?.('Claude Code did not list its other models');
    return null;
  } finally {
    await rm(cwd, { force: true, recursive: true });
  }
}

/** The models a probe read, and whether the versions outside the picker are missing. */
export type ProbeModels = Required<Pick<LoginMetadata, 'models'>> &
  Pick<LoginMetadata, 'modelsIncomplete'>;

/**
 * Adds the versions outside the picker after the list, each id once.
 *
 * @param models - The picker's rows.
 * @param more - The versions outside the picker; null when they could not be asked for.
 * @returns Both, at most `MAX_AGENT_MODELS`; marked incomplete without an answer,
 * so that the server keeps the versions it already had.
 */
function withMoreModels(
  models: readonly AgentModel[],
  more: readonly AgentModel[] | null,
): ProbeModels {
  const listed = new Set(models.map(({ id }) => id));
  return {
    models: [...models, ...(more ?? []).filter(({ id }) => !listed.has(id))].slice(
      0,
      MAX_AGENT_MODELS,
    ),
    ...(more === null ? { modelsIncomplete: true as const } : {}),
  };
}

const CliOutputOnError = z.object({ stdout: z.string().min(1) });
const CLAUDE_LIST_REQUEST_ID = 'catalog-models';
const CLAUDE_LIST_COMMAND = [
  'claude',
  '--print',
  '--input-format',
  'stream-json',
  '--output-format',
  'stream-json',
  '--verbose',
  '--strict-mcp-config',
  '--setting-sources',
  '',
  '--no-session-persistence',
  '--settings',
  '{"disableAllHooks":true}',
];
const ClaudeModelList = z.object({
  type: z.literal('control_response'),
  response: z.object({
    subtype: z.literal('success'),
    request_id: z.literal(CLAUDE_LIST_REQUEST_ID),
    response: z.object({
      models: z.array(
        z.object({
          value: z.string(),
          displayName: z.string(),
          /** The concrete model the row runs, for example `claude-opus-5-5`. */
          resolvedModel: z.string().optional(),
          supportedEffortLevels: z.array(z.string()).optional(),
        }),
      ),
    }),
  }),
});

type NativeClaudeModel = z.infer<typeof ClaudeModelList>['response']['response']['models'][number];

/**
 * The name of a native row the adapter did not report: its own, with the
 * version of the concrete model it runs when the name is the bare family
 * ("Opus" running `claude-opus-5-5` reads "Opus 5.5").
 *
 * @param row - The native row.
 * @returns The name to show.
 */
function nativeClaudeName(row: NativeClaudeModel): string {
  const concrete = row.resolvedModel === undefined ? null : claudeModelName(row.resolvedModel);
  const family = `${row.displayName.trim().toLowerCase()} `;
  return concrete?.toLowerCase().startsWith(family) === true ? concrete : row.displayName;
}

/**
 * The name of the native `default` row: "Default (Opus 5.5)" when it says what it runs.
 *
 * @param row - The native `default` row.
 * @param rows - Every native row.
 * @returns The name to show.
 */
function nativeDefaultName(row: NativeClaudeModel, rows: readonly NativeClaudeModel[]): string {
  if (row.resolvedModel === undefined) return row.displayName;
  const same = rows.find(
    (other) => other.value !== 'default' && other.resolvedModel === row.resolvedModel,
  );
  const runs = same === undefined ? claudeModelName(row.resolvedModel) : nativeClaudeName(same);
  return runs === null ? row.displayName : `${DEFAULT_SETTING_LABEL} (${runs})`;
}

/**
 * Completes the adapter's rows with the native CLI's list.
 *
 * @remarks
 * A row the adapter reported keeps its name and options: the adapter's name
 * carries the version, the native one is the bare alias ("Opus"). The native
 * list adds each row's effort levels, and the rows the adapter left out.
 *
 * @param argv - The native CLI's listing command.
 * @param cwd - The account home.
 * @param env - Environment of the CLI.
 * @param signal - The sign-in or probe deadline.
 * @param primary - The adapter's rows.
 * @returns The adapter's rows, completed.
 * @throws When Claude Code does not answer its list.
 */
async function listNativeClaudeModels(
  argv: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
  primary: readonly AgentModel[],
): Promise<AgentModel[]> {
  const [command, ...args] = argv;
  if (command === undefined) throw new Error('Missing Claude model listing command');
  const request = execFileAsync(command, args, {
    cwd,
    env: { ...env, ...CLAUDE_CONTAINER_ENV },
    signal,
    timeout: MODEL_LOOKUP_TIMEOUT_MS,
    killSignal: 'SIGKILL',
    maxBuffer: 512 * 1024,
  });
  const input = request.child.stdin;
  input?.on('error', () => undefined);
  input?.end(
    JSON.stringify({
      type: 'control_request',
      request_id: CLAUDE_LIST_REQUEST_ID,
      request: { subtype: 'list_models' },
    }) + '\n',
  );
  const { stdout } = await request.catch((error: unknown) => {
    const output = CliOutputOnError.safeParse(error);
    if (!output.success) throw error;
    return output.data;
  });
  const primaryIds = new Set(primary.map(({ id }) => id));
  const models = new Map<string, AgentModel>(
    primary.map((model) => [model.id, { ...model, featured: true }]),
  );
  for (const line of stdout.split('\n')) {
    if (!line.startsWith('{')) continue;
    const parsed = ClaudeModelList.safeParse(JSON.parse(line));
    if (!parsed.success) continue;
    const rows = parsed.data.response.response.models;
    for (const [index, raw] of rows.entries()) {
      const supportedEfforts = AGENT_EFFORTS.filter((effort) =>
        raw.supportedEffortLevels?.includes(effort),
      );
      const reported = models.get(raw.value);
      if (reported !== undefined) {
        if (supportedEfforts.length > 0) models.set(reported.id, { ...reported, supportedEfforts });
        continue;
      }
      const row = AgentModelSchema.safeParse({
        id: raw.value,
        label: raw.value === 'default' ? nativeDefaultName(raw, rows) : nativeClaudeName(raw),
        isDefault: raw.value === 'default',
        featured: primaryIds.size === 0 && index < 4,
        supportedEfforts,
      });
      if (row.success) models.set(row.data.id, row.data);
    }
    return [...models.values()].slice(0, MAX_AGENT_MODELS);
  }
  throw new Error('Claude Code did not report its full model list');
}

/**
 * Asks the signed-in CLI for its display identity and models on the same account volume.
 * Optional lookups are bounded. Output and errors can contain private values and stay local.
 * @param config - The sign-in and its account home.
 * @param homeVariable - The vendor's configuration directory variable.
 * @param env - Runner environment, filtered for the CLI.
 * @param signal - The sign-in deadline or shutdown signal.
 * @returns Only validated email and model metadata, when available. A Claude
 * list is marked incomplete: a sign-in never asks for the versions outside the
 * picker, since its success is reported only once this returns and the server
 * ends a sign-in that was not reported in time. A refresh asks.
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
  const adapterCommand = config.modelCommand ?? (useRealCli ? [CLAUDE_ACP_COMMAND] : []);
  const [email, primary] = await Promise.all([
    claudeEmail(
      config.identityCommand ?? (useRealCli ? ['claude', 'auth', 'status'] : []),
      config.agentHome,
      cliEnv,
      signal,
    ).catch(() => undefined),
    // Without each row's options: a sign-in never waits for optional work.
    claudeModels(adapterCommand, cliEnv, signal, false).catch(() => []),
  ]);
  const nativeCommand = config.fullModelCommand ?? (useRealCli ? CLAUDE_LIST_COMMAND : undefined);
  const listed =
    nativeCommand === undefined
      ? primary
      : await listNativeClaudeModels(
          nativeCommand,
          config.agentHome,
          cliEnv,
          signal,
          primary,
        ).catch(() => primary);
  if (listed.length === 0) return email === undefined ? {} : { email };
  return { ...(email === undefined ? {} : { email }), ...withMoreModels(listed, null) };
}

/**
 * Reads models from an already authenticated agent without submitting a prompt.
 * @param config - Probe mode and disposable account home.
 * @param homeVariable - Vendor's CLI configuration-directory variable.
 * @param env - Runner environment, filtered for the CLI.
 * @param signal - Probe deadline or shutdown signal.
 * @param token - Optional pasted Claude OAuth token, delivered to the CLI only.
 * @param warn - Told when Claude Code did not list the versions outside its picker.
 * @returns Non-empty CLI model list, marked incomplete when Claude Code could
 * not be asked for the versions outside its picker.
 * @throws ProbeSignedOut when the CLI reports a signed-out account.
 */
export async function readProbeModels(
  config: AgentLoginConfig,
  homeVariable: 'CLAUDE_CONFIG_DIR' | 'CODEX_HOME',
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
  token: string | null,
  warn?: LoginMetadataWarning,
): Promise<ProbeModels> {
  const cliEnv = agentEnvironment(env, {
    [homeVariable]: config.agentHome,
    ...(token === null ? {} : { CLAUDE_CODE_OAUTH_TOKEN: token }),
  });
  if (config.agent === 'codex') {
    const [command, ...args] = config.identityCommand ?? [CODEX_COMMAND, 'app-server'];
    if (command === undefined) throw new Error('Missing model probe command');
    const { models } = await codexMetadata(command, args, config.agentHome, cliEnv, signal, true);
    if (models === undefined || models.length === 0) throw new Error('Empty model probe response');
    return { models };
  }
  const [command, ...args] = config.identityCommand ?? ['claude', 'auth', 'status'];
  if (command === undefined) throw new Error('Missing model probe command');
  const status = await execFileAsync(command, args, {
    cwd: config.agentHome,
    env: cliEnv,
    timeout: REQUEST_TIMEOUT_MS,
    signal,
    maxBuffer: 64 * 1024,
  }).catch((error: unknown) => {
    const output = CliOutputOnError.safeParse(error);
    if (!output.success) throw error;
    return output.data;
  });
  const signedIn = z.object({ loggedIn: z.boolean() }).parse(JSON.parse(status.stdout));
  if (!signedIn.loggedIn) throw new ProbeSignedOut();
  const adapterCommand = config.modelCommand ?? [CLAUDE_ACP_COMMAND];
  const primary = await claudeModels(adapterCommand, cliEnv, signal, true).catch(() => []);
  const listed = await listNativeClaudeModels(
    config.fullModelCommand ?? CLAUDE_LIST_COMMAND,
    config.agentHome,
    cliEnv,
    signal,
    primary,
  );
  if (listed.length === 0) throw new Error('Empty model probe response');
  // Last: whatever happens to it, the list above is already read.
  return withMoreModels(listed, await moreClaudeModels(adapterCommand, cliEnv, signal, warn));
}
