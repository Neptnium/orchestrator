import { addAbortListener } from 'node:events';
import { isDeepStrictEqual } from 'node:util';
import { access, mkdir, readlink, symlink, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import {
  AGENT_AUTH_EXPIRED,
  AGENT_AUTH_MISSING,
  AGENT_DRIVER_DEFINITIONS,
  AGENT_EFFORTS,
  agentOptionsProblem,
  AgentModelSchema,
  refusedAgentOptions,
  choosePermissionOption,
  DEFAULT_PLAN_ID,
  MAX_PLAN_ENTRIES,
  MAX_TOOL_PATHS,
  MAX_USAGE_METERS,
  UsageMeterSchema,
  ToolPathSchema,
  type ToolFileLines,
  type UsageMeter,
  MAX_AGENT_MODELS,
  ModelIdSchema,
  MODEL_GATEWAY_TOKEN_ENV,
  type AgentModel,
  type AgentOptions,
  type EventPayload,
} from '@app/protocol';
import { z } from 'zod';
import { CHILD_TLS_ENV_NAMES } from '../connection/runner-tls.js';
import { ToolOutput } from './timeline-details.js';
import { AgentProcess, agentEnvironment, agentFailure } from './agent-process.js';
import {
  AgentOptionsRefusedError,
  type AgentDriver,
  type AgentSession,
  type AgentModelCatalog,
  type AgentSettings,
  type DriverSessionContext,
  FatalDriverError,
  type PermissionOption,
  type TurnContext,
  type TurnResult,
} from './agent-driver.js';
import { JsonLineRpc, RpcRequestError, type RpcError } from './json-line-rpc.js';
import { resolveMcpServers } from './project-mcp.js';
import { RUNNER_VERSION } from '../version.js';

/** Executable of the Codex CLI installed in the agents image. */
export const CODEX_COMMAND = 'codex';

/**
 * Thread settings. The sandbox container is the security boundary, so Codex's
 * own Linux sandbox (bubblewrap, which needs user namespaces that an
 * unprivileged container usually lacks) is turned off; Codex still asks for
 * approval when it judges it needs to (`on-request`).
 */
export const CODEX_THREAD_SETTINGS = {
  sandbox: 'danger-full-access',
  approvalPolicy: 'on-request',
} as const;

/** Id of the provider the runner defines for Codex when it uses the model gateway. */
export const CODEX_GATEWAY_PROVIDER_ID = 'model_gateway';

/**
 * Builds the `codex` arguments that send its model requests to the model
 * gateway.
 *
 * @remarks
 * A custom model provider (learn.chatgpt.com/docs/config-file/config-advanced.md,
 * "Custom model providers"), given as `-c` overrides before the subcommand
 * so nothing is written to the sandbox volume: `base_url` is the gateway's
 * (Codex posts to `<base_url>/responses`), `env_key` names the variable
 * holding the gateway token, sent as `Authorization: Bearer`, and
 * `wire_api` is the Responses API. A custom provider needs no OpenAI login
 * (`requiresOpenaiAuth` is false), so no device code is asked for.
 *
 * @param gateway - The session's gateway, if any.
 * @returns The arguments; none without a gateway for the OpenAI API.
 */
export function codexGatewayArgs(gateway: DriverSessionContext['modelGateway']): string[] {
  if (gateway?.api !== 'openai') return [];
  const provider = `model_providers.${CODEX_GATEWAY_PROVIDER_ID}`;
  // A JSON string is a valid TOML basic string.
  const toml = (value: string): string => JSON.stringify(value);
  return [
    '-c',
    `model_provider=${toml(CODEX_GATEWAY_PROVIDER_ID)}`,
    '-c',
    `${provider}.name=${toml('Model gateway')}`,
    '-c',
    `${provider}.base_url=${toml(gateway.baseUrl)}`,
    '-c',
    `${provider}.env_key=${toml(MODEL_GATEWAY_TOKEN_ENV.openai)}`,
    '-c',
    `${provider}.wire_api=${toml('responses')}`,
  ];
}

/** How long a device-code login may take before the turn fails. */
const LOGIN_TIMEOUT_MS = 15 * 60_000;
const MAX_EARLY_TURN_BYTES = 8 * 1024 * 1024;
const MAX_EARLY_TURN_MESSAGES = 256;
const TERMINAL_POLL_MS = 2000;
const OPTIONAL_READ_DEADLINE_MS = 5000;
const TERMINAL_STOP_DEADLINE_MS = 5000;
const TERMINAL_PAGE_SIZE = 100;
const MAX_TERMINAL_PAGES = 4;
const EARLY_TURN_OVERFLOW = { code: -32000, message: 'too many messages before turn/start reply' };

/** Options of {@link CodexDriver}. */
export interface CodexDriverOptions {
  /**
   * Opens the app-server connection. Defaults to spawning
   * `codex app-server` in the workdir. Tests pass in-memory streams.
   */
  connect?: (workdir: string) => {
    input: Readable;
    output: Writable;
    process: AgentProcess | null;
  };
  /** Environment the agent process inherits (default `process.env`). */
  env?: NodeJS.ProcessEnv;
  /**
   * Codex home directory (credentials and config). Defaults to
   * `<data dir>/codex-home`, on the sandbox volume, so a login survives
   * container restarts.
   */
  codexHome?: string;
  /**
   * The agent account's credential volume (`ORCH_AGENT_HOME`), where Codex's
   * own sign-in keeps the user's ChatGPT credentials: `CODEX_HOME`, unless
   * the session uses the model gateway (an API-key account: the key never
   * enters the sandbox); that session keeps to the sandbox's own home, off
   * the volume other sandboxes of the account use.
   */
  accountHome?: string;
}

// The projections below cover the fields the driver reads from Codex 0.179.0.
const Id = z.string().min(1);
const LocalId = Id.max(200);
const InitializeResult = z.object({
  userAgent: z.string(),
  codexHome: z.string(),
  platformFamily: z.string(),
  platformOs: z.string(),
});
const AccountResult = z.object({
  account: z
    .object({
      type: z.enum(['apiKey', 'chatgpt', 'amazonBedrock', 'gcp']),
      email: z.string().nullish(),
      planType: z.string().nullish(),
    })
    .nullish(),
  requiresOpenaiAuth: z.boolean(),
});
const ThreadStartResult = z.object({
  thread: z.object({ id: Id }),
  model: Id.optional(),
  reasoningEffort: Id.nullish(),
});
const ModelListResult = z.object({
  data: z.array(
    z.object({
      model: Id,
      displayName: Id,
      hidden: z.boolean(),
      isDefault: z.boolean(),
      supportedReasoningEfforts: z.array(z.object({ reasoningEffort: Id })),
      defaultReasoningEffort: Id,
      /** Speed tiers; `priority` is fast mode. Absent from older app-servers. */
      serviceTiers: z.array(z.object({ id: Id })).nullish(),
      /** Deprecated list of extra tiers (`fast`), still sent next to `serviceTiers`. */
      additionalSpeedTiers: z.array(Id).nullish(),
      /** Tier a turn gets when none is asked for, for example `priority`. */
      defaultServiceTier: Id.nullish(),
    }),
  ),
  nextCursor: Id.nullish(),
});
/** Codex's service tier for fast mode (`priority`; the TUI calls it Fast). */
export const CODEX_FAST_SERVICE_TIER = 'priority';

/** Codex's service tier sentinel for "standard speed, ignore the model's default tier". */
export const CODEX_DEFAULT_SERVICE_TIER = 'default';

/** A model of the Codex catalog, with what the driver needs to apply settings. */
export interface CodexModelRow {
  /** The model, as the picker lists it. */
  model: AgentModel;
  /** Effort Codex uses when none is asked for. */
  defaultEffort: string;
  /** Tier Codex uses when none is asked for; null: standard. */
  defaultServiceTier: string | null;
}

/**
 * Reads the full model catalog from a connected Codex app-server.
 * @param rpc - An initialized app-server connection.
 * @param defaultModel - A session's remembered default, when known.
 * @param timeoutMs - Optional total time budget for pagination.
 * @returns Models and their default effort, in the app-server's order.
 */
export async function listCodexModels(
  rpc: JsonLineRpc,
  defaultModel: string | null = null,
  timeoutMs?: number,
): Promise<Map<string, CodexModelRow>> {
  const deadline = timeoutMs === undefined ? undefined : performance.now() + timeoutMs;
  const models = new Map<string, CodexModelRow>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  do {
    if (deadline !== undefined && performance.now() >= deadline) {
      throw new Error('Codex model listing timed out');
    }
    const response = await rpc.request(
      'model/list',
      {
        cursor,
        limit: MAX_AGENT_MODELS,
        includeHidden: true,
      },
      ModelListResult,
      deadline === undefined ? undefined : Math.max(1, deadline - performance.now()),
    );
    for (const row of response.data) {
      const model = AgentModelSchema.safeParse({
        id: row.model,
        label: row.displayName,
        featured: !row.hidden,
        isDefault: defaultModel === null ? row.isDefault : row.model === defaultModel,
        supportedEfforts: AGENT_EFFORTS.filter((effort) =>
          row.supportedReasoningEfforts.some(({ reasoningEffort }) => reasoningEffort === effort),
        ),
        // Codex's own test of fast mode support (`supports_fast_mode`). The
        // list says it for every model: `false` for a model without it.
        supportedOptions: {
          fastMode:
            (row.serviceTiers ?? []).some(({ id }) => id === CODEX_FAST_SERVICE_TIER) ||
            (row.additionalSpeedTiers ?? []).includes('fast'),
        },
      });
      if (model.success)
        models.set(model.data.id, {
          model: model.data,
          defaultEffort: row.defaultReasoningEffort,
          defaultServiceTier: row.defaultServiceTier ?? null,
        });
      if (models.size === MAX_AGENT_MODELS) break;
    }
    cursor = response.nextCursor ?? undefined;
    if (cursor === undefined || cursors.has(cursor) || cursors.size >= MAX_AGENT_MODELS) break;
    cursors.add(cursor);
  } while (models.size < MAX_AGENT_MODELS);
  return models;
}

const TurnStartResult = z.object({
  turn: z.object({ id: Id, status: z.enum(['inProgress', 'completed', 'interrupted', 'failed']) }),
});
const EmptyResult = z.object({});
const DeviceCodeResult = z.object({
  type: z.literal('chatgptDeviceCode'),
  loginId: Id,
  verificationUrl: z.string(),
  userCode: z.string(),
});
const LoginCompleted = z.object({
  loginId: Id.nullish(),
  success: z.boolean(),
  error: z.string().nullish(),
});

const RateWindow = z.object({
  usedPercent: z.number().min(0).nullish(),
  windowDurationMins: z
    .int()
    .positive()
    .max(Math.floor(Number.MAX_SAFE_INTEGER / 60))
    .nullish(),
  resetsAt: z.int().min(0).max(253402300799).nullish(),
});
const RateLimit = z.object({
  limitId: Id.nullish(),
  limitName: z.string().nullish(),
  normalModelSlug: z.string().nullish(),
  primary: RateWindow.nullish(),
  secondary: RateWindow.nullish(),
  planType: z.string().nullish(),
});
const RateLimitUpdate = z.object({ rateLimits: RateLimit });
const RateLimitResult = RateLimitUpdate.extend({
  rateLimitsByLimitId: z.record(Id, RateLimit).nullish(),
});

const BackgroundTerminal = z.object({ itemId: LocalId, processId: Id, command: z.string() });
const BackgroundTerminals = z.object({
  data: z.array(BackgroundTerminal).max(TERMINAL_PAGE_SIZE),
  nextCursor: Id.nullish(),
});
const Terminated = z.object({ terminated: z.boolean() });
const FileChange = z.object({
  path: z.string(),
  diff: z.string(),
  kind: z
    .object({ type: z.enum(['add', 'delete', 'update']), movePath: z.string().nullish() })
    .optional(),
});

const Item = z.object({
  type: Id,
  id: LocalId,
  text: z.string().optional(),
  command: z.string().optional(),
  cwd: z.string().optional(),
  status: z.string().optional(),
  aggregatedOutput: z.string().nullish(),
  exitCode: z.int().nullish(),
  changes: z.array(FileChange).optional(),
  commandActions: z.array(z.object({ path: z.string().nullish() })).optional(),
  server: z.string().optional(),
  tool: z.string().optional(),
  arguments: z.unknown().optional(),
  result: z.unknown().optional(),
  error: z.unknown().optional(),
  query: z.string().optional(),
});
const McpToolResult = z.object({
  content: z.array(z.unknown()),
  structuredContent: z.unknown().optional(),
  isError: z.boolean().optional(),
});
const McpToolError = z.object({ message: z.string() });
const TurnScope = z.object({ threadId: Id, turnId: Id });
const Delta = TurnScope.extend({
  itemId: LocalId,
  delta: z.string(),
  summaryIndex: z.int().nonnegative().optional(),
  contentIndex: z.int().nonnegative().optional(),
});
const TurnError = z.object({ message: z.string(), codexErrorInfo: z.unknown().optional() });
const CompletedTurn = z.object({
  id: Id,
  status: z.enum(['completed', 'interrupted', 'failed']),
  error: TurnError.nullish(),
});
const CodexTokenCounts = z.object({
  inputTokens: z.int().nonnegative(),
  outputTokens: z.int().nonnegative(),
});
const CodexTokenUsage = z.object({ total: CodexTokenCounts, last: CodexTokenCounts });
const TurnNotification = z.discriminatedUnion('method', [
  z.object({
    method: z.enum([
      'item/agentMessage/delta',
      'item/reasoning/summaryTextDelta',
      'item/reasoning/textDelta',
    ]),
    params: Delta,
  }),
  z.object({
    method: z.enum(['item/started', 'item/completed']),
    params: TurnScope.extend({ item: Item }),
  }),
  z.object({
    method: z.literal('item/commandExecution/outputDelta'),
    params: Delta,
  }),
  z.object({
    method: z.literal('item/fileChange/patchUpdated'),
    params: TurnScope.extend({ itemId: Id, changes: z.array(FileChange) }),
  }),
  z.object({
    method: z.literal('turn/plan/updated'),
    params: TurnScope.extend({
      explanation: z.string().nullish(),
      plan: z.array(
        z.object({ step: z.string(), status: z.enum(['pending', 'inProgress', 'completed']) }),
      ),
    }),
  }),
  z.object({
    method: z.literal('error'),
    params: TurnScope.extend({ error: TurnError, willRetry: z.boolean() }),
  }),
  z.object({
    method: z.literal('thread/tokenUsage/updated'),
    params: TurnScope.extend({ tokenUsage: z.unknown() }),
  }),
  z.object({
    method: z.literal('turn/completed'),
    params: z.object({ threadId: Id, turn: CompletedTurn }),
  }),
]);
const Approval = TurnScope.extend({ itemId: LocalId, reason: z.string().nullish() });
const CommandApproval = Approval.extend({ command: z.string().nullish() });

type CodexItem = z.infer<typeof Item>;
type CodexRateLimit = z.infer<typeof RateLimit>;
type CodexTerminal = z.infer<typeof BackgroundTerminal>;
type ToolDetails = Pick<EventPayload<'tool.updated'>, 'title' | 'input' | 'command' | 'paths'>;

type TurnInfo = z.infer<typeof CompletedTurn>;

type ToolKind = EventPayload<'tool.call'>['kind'];

/** Approval options offered for every Codex approval request. */
const APPROVAL_OPTIONS: PermissionOption[] = [
  { optionId: 'accept', label: 'Allow', kind: 'allow_once' },
  { optionId: 'acceptForSession', label: 'Allow for this session', kind: 'allow_always' },
  { optionId: 'decline', label: 'Deny', kind: 'reject_once' },
];

/**
 * {@link AgentDriver} for OpenAI Codex, driven through `codex app-server`
 * (JSON-RPC over stdio, protocol v2: threads, turns, items).
 *
 * @remarks
 * Authentication uses the user's ChatGPT subscription: when Codex is not
 * logged in, the first turn starts a device-code login and shows the
 * verification URL and code in the session as assistant text; the turn
 * continues once the login completes. Credentials are stored as a file in
 * `CODEX_HOME` on the sandbox volume. See docs/real-agents.md.
 * Turn notifications and approvals are scoped to the thread and the turn
 * returned by `turn/start`. An unexpected connection loss stops the child
 * and reports a fatal driver error.
 */
export class CodexDriver implements AgentDriver {
  readonly id = 'codex' as const;
  /** Display metadata of this driver. */
  readonly definition = AGENT_DRIVER_DEFINITIONS[this.id];

  /**
   * Creates the driver.
   *
   * @param dataDir - Runner data directory (the sandbox volume).
   * @param options - Connection override (tests), environment, Codex home.
   */
  constructor(
    private readonly dataDir: string,
    private readonly options: CodexDriverOptions = {},
  ) {}

  /**
   * Starts `codex app-server`, performs the handshake and opens a thread.
   *
   * @param ctx - Session context.
   * @returns The session.
   * @throws Error when the process cannot start or the handshake fails.
   */
  async startSession(ctx: DriverSessionContext): Promise<AgentSession> {
    ctx.startupSignal?.throwIfAborted();
    const local = this.options.codexHome ?? join(this.dataDir, 'codex-home');
    // Through the model gateway, Codex needs no login: the account's shared
    // volume is only for its own sign-in.
    const accountHome = this.options.accountHome ?? local;
    const previousHome = ctx.modelGateway === undefined ? accountHome : local;
    const sessionHome =
      ctx.instructions === undefined ? undefined : join(ctx.instructions.home, '.codex');
    // Older threads live in the original home. A config in a session home
    // marks that this thread started with the new home and can resume there.
    const nativeInstructions =
      sessionHome !== undefined &&
      (ctx.conversation?.id === undefined || (await hasCodexConfig(sessionHome)));
    const codexHome = nativeInstructions ? sessionHome : previousHome;
    let connection = this.options.connect?.(ctx.workdir);
    if (connection === undefined) {
      await prepareCodexHome(codexHome);
      if (nativeInstructions) {
        await configureCodexCredential(codexHome, accountHome, ctx.modelGateway !== undefined);
      }
      ctx.startupSignal?.throwIfAborted();
      const process = new AgentProcess(
        CODEX_COMMAND,
        [...codexGatewayArgs(ctx.modelGateway), 'app-server'],
        ctx.workdir,
        agentEnvironment(
          this.options.env ?? globalThis.process.env,
          {
            ...ctx.env,
            ...(ctx.instructions === undefined ? {} : { HOME: ctx.instructions.home }),
            CODEX_HOME: codexHome,
            ...ctx.credential,
          },
          ['OPENAI_API_KEY', 'CODEX_API_KEY'],
        ),
        ctx.agentStopGraceMs,
      );
      connection = { ...process.nodeStreams(), process };
    }
    const session = new CodexSession(ctx, connection.process, nativeInstructions);
    try {
      await session.open(connection.input, connection.output);
      ctx.startupSignal?.throwIfAborted();
      session.throwIfFatal();
    } catch (error) {
      await session.close();
      ctx.startupSignal?.throwIfAborted();
      throw error instanceof FatalDriverError
        ? error
        : agentFailure('codex', error, connection.process);
    }
    return session;
  }
}

/**
 * Writes Codex's config so credentials are stored in a file (there is no
 * keyring in a container). Leaves an existing config alone.
 *
 * @param codexHome - Codex home directory.
 */
async function prepareCodexHome(codexHome: string): Promise<void> {
  await mkdir(codexHome, { recursive: true, mode: 0o700 });
  await writeFile(join(codexHome, 'config.toml'), 'cli_auth_credentials_store = "file"\n', {
    flag: 'wx',
  }).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  });
}

async function hasCodexConfig(home: string): Promise<boolean> {
  try {
    await access(join(home, 'config.toml'));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

async function configureCodexCredential(
  home: string,
  accountHome: string,
  usesGateway: boolean,
): Promise<void> {
  // The pinned Codex resolves the auth-file symlink before atomically
  // saving a refresh, so parallel sessions keep a single credential.
  const source = join(accountHome, 'auth.json');
  const target = join(home, 'auth.json');
  if (usesGateway) {
    const linked = await readlink(target).catch((error: unknown) => {
      const { code } = error as NodeJS.ErrnoException;
      if (code === 'ENOENT' || code === 'EINVAL') return null;
      throw error;
    });
    if (linked === source) await unlink(target);
    return;
  }
  await mkdir(accountHome, { recursive: true, mode: 0o700 });
  try {
    await symlink(source, target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    if ((await readlink(target)) !== source) throw error;
  }
}

/** One Codex thread; at most one turn runs at a time. */
class CodexSession implements AgentSession {
  private rpc: JsonLineRpc | null = null;
  private fatal: FatalDriverError | null = null;
  private stopping: Promise<void> | null = null;
  private threadId: string | null = null;
  private loggedIn = false;
  private account: z.infer<typeof AccountResult>['account'];
  private rateLimits = new Map<string, CodexRateLimit>();
  private rateRevision = 0;
  private terminals = new Map<string, CodexTerminal>();
  private readonly terminalTurns = new Map<
    string,
    { turnId: string; agentTurnId: string | null }
  >();
  private readonly terminating = new Map<string, { exitCode?: number }>();
  private terminalPoll: ReturnType<typeof setInterval> | undefined;
  private polling = false;
  private terminalRevision = 0;
  private turn: CodexTurn | null = null;
  private models = new Map<string, CodexModelRow>();
  private modelsKnown = false;
  private defaultModel: string | null = null;
  private defaultEffort: string | null = null;
  private currentModel: string | null = null;
  private settings: AgentSettings = { model: null, effort: null };
  private appliedSettings = this.settings;
  /** Whether a turn of this app-server already sent a service tier. */
  private serviceTierSent = false;
  /** Whether the thread was resumed (it keeps the tier its last turns used). */
  private threadResumed = false;
  private rejectLogin: ((error: Error) => void) | null = null;
  private readonly loginWaiters = new Map<
    string,
    (success: boolean, error: string | null) => void
  >();

  constructor(
    private readonly ctx: DriverSessionContext,
    private readonly process: AgentProcess | null,
    private readonly nativeInstructions: boolean,
  ) {}

  async open(input: Readable, output: Writable): Promise<void> {
    const rpc = new JsonLineRpc(input, output, {
      onRequest: (method, params, bytes) => this.onRequest(method, params, bytes),
      onNotification: (method, params, bytes) => {
        this.onNotification(method, params, bytes);
      },
    });
    this.rpc = rpc;
    void rpc.ended.then((error) => {
      this.turn?.finish(error);
      this.rejectLogin?.(new RpcRequestError('account/login', error));
      if (this.rpc !== rpc) return;
      const failure = agentFailure(
        'codex',
        new Error(`Codex connection lost: ${error.message}`),
        this.process,
      );
      this.fatal = new FatalDriverError(failure.message, 'codex_connection_lost');
      void this.close().catch((stopError: unknown) => {
        this.ctx.log.warn('Stopping Codex after connection loss failed', {
          error: String(stopError),
        });
      });
      // Startup failures are reported by startSession before the runtime owns the driver.
      if (this.threadId !== null) this.ctx.onFatal?.(this.fatal);
    });
    const signal = this.ctx.startupSignal;
    using _abort =
      signal === undefined
        ? undefined
        : addAbortListener(signal, () => {
            // Close locally before the disconnect handler sees the transport end.
            // startSession awaits the same shutdown when open rejects.
            void this.close().catch(() => undefined);
          });
    await rpc.request(
      'initialize',
      {
        clientInfo: { name: 'orch-runner', title: 'Orchestrator runner', version: RUNNER_VERSION },
        capabilities: { experimentalApi: true },
      },
      InitializeResult,
    );
    rpc.notify('initialized', {});
    const account = await rpc.request('account/read', {}, AccountResult);
    this.loggedIn = account.account != null || !account.requiresOpenaiAuth;
    this.account = account.account;
    const servers = resolveMcpServers(this.ctx.mcp, { http: true });
    const mcpServers = Object.fromEntries(
      servers.map((server) => [
        server.name,
        server.type === 'stdio'
          ? {
              command: server.command,
              args: server.args,
              env: server.env,
              cwd: this.ctx.workdir,
              // Codex starts stdio servers with an allowlisted environment.
              env_vars: [
                'HTTP_PROXY',
                'HTTPS_PROXY',
                'http_proxy',
                'https_proxy',
                'NO_PROXY',
                'no_proxy',
                'NODE_USE_ENV_PROXY',
                ...CHILD_TLS_ENV_NAMES,
              ],
            }
          : { url: server.url, http_headers: server.headers },
      ]),
    );
    const threadId = this.ctx.conversation?.id;
    const instructions = this.ctx.instructions?.markdown;
    const config = {
      ...(servers.length === 0 ? {} : { mcp_servers: mcpServers }),
      ...(this.nativeInstructions && instructions !== undefined
        ? { project_doc_max_bytes: 32 * 1024 + Buffer.byteLength(instructions) }
        : {}),
    };
    const started = await rpc.request(
      threadId === undefined ? 'thread/start' : 'thread/resume',
      {
        ...(threadId === undefined ? {} : { threadId }),
        cwd: this.ctx.workdir,
        ...CODEX_THREAD_SETTINGS,
        ...(Object.keys(config).length === 0 ? {} : { config }),
        developerInstructions:
          [
            this.ctx.browserInstructions,
            this.ctx.resourceInstructions,
            this.nativeInstructions ? undefined : instructions,
          ]
            .filter(Boolean)
            .join('\n\n') || undefined,
      },
      ThreadStartResult,
    );
    if (threadId !== undefined && threadId !== started.thread.id) {
      throw new Error('Codex resumed an unexpected thread');
    }
    this.threadResumed = threadId !== undefined;
    this.threadId = started.thread.id;
    if (threadId === undefined) await this.ctx.conversation?.saveId(this.threadId);
    this.defaultModel = ModelIdSchema.safeParse(started.model).data ?? null;
    this.currentModel = this.defaultModel;
    this.defaultEffort = started.reasoningEffort ?? null;
    await this.refreshModels(rpc);
    if (this.ctx.emit !== undefined) {
      if (this.loggedIn) void this.readRateLimits(rpc);
      this.terminalPoll = setInterval(() => {
        if (this.turn !== null || this.terminals.size > 0) void this.pollTerminals();
      }, TERMINAL_POLL_MS);
      this.terminalPoll.unref();
    }
    this.ctx.log.info('codex thread started', {
      sessionId: this.ctx.sessionId,
      loggedIn: this.loggedIn,
    });
  }

  modelCatalog(): AgentModelCatalog | null {
    if (!this.modelsKnown) return null;
    return {
      models: [...this.models.values()].map(({ model }) => model),
      currentModelId: this.currentModel,
    };
  }

  async configure(settings: AgentSettings): Promise<void> {
    if (this.rpc !== null && this.loggedIn) await this.refreshModels(this.rpc);
    this.validateSettings(settings);
    this.settings = settings;
  }

  private async refreshModels(rpc: JsonLineRpc): Promise<void> {
    let models: Awaited<ReturnType<typeof listCodexModels>>;
    try {
      models = await listCodexModels(rpc, this.defaultModel);
    } catch (error) {
      // A server can be usable before login, even when its catalog is not.
      this.ctx.log.debug('Could not read the Codex model catalog', {
        error: agentFailure('codex', error, this.process).message,
      });
      return;
    }
    this.models = models;
    this.modelsKnown = this.loggedIn || models.size > 0;
    this.ctx.onModelsChanged?.();
  }

  private validateSettings({ model, effort, agentOptions }: AgentSettings): void {
    if (this.models.size === 0) {
      this.refuseOptions(undefined, agentOptions);
      return;
    }
    const id = model ?? this.defaultModel;
    const available = id === null ? undefined : this.models.get(id);
    if (
      (model !== null && available === undefined) ||
      (effort !== null &&
        available !== undefined &&
        !available.model.supportedEfforts.includes(effort))
    ) {
      throw new Error('Codex does not offer the requested model or reasoning effort');
    }
    // Codex drops a tier the model does not list without an error: refuse it here.
    this.refuseOptions(available?.model, agentOptions);
  }

  /**
   * Refuses the agent options Codex or the model does not take.
   *
   * @param model - The model's catalog entry, when the catalog lists it.
   * @param agentOptions - The options asked for.
   * @throws AgentOptionsRefusedError naming them.
   */
  private refuseOptions(
    model: AgentModel | undefined,
    agentOptions: AgentOptions | undefined,
  ): void {
    const problem = agentOptionsProblem('codex', model, agentOptions);
    if (problem === null) return;
    throw new AgentOptionsRefusedError(refusedAgentOptions('codex', model, agentOptions), problem);
  }

  /**
   * Service tier to send with a turn that applies new settings.
   *
   * @remarks
   * Fast mode is the `priority` tier. Off is sent as `default` (standard
   * speed, overriding a model whose catalog default is `priority`) when fast
   * mode was on before, the model is fast by default, or the thread was
   * resumed and no tier was sent yet (it may keep `priority`); otherwise nothing is
   * sent, so Codex keeps its own choice. A tier applies to this turn and the
   * following ones.
   *
   * @param model - The model the turn runs on, when known.
   * @returns The tier, or undefined to send none.
   */
  private serviceTierOverride(model: string | undefined): string | undefined {
    if (this.settings.agentOptions?.fastMode === true) return CODEX_FAST_SERVICE_TIER;
    const defaultTier = model === undefined ? null : this.models.get(model)?.defaultServiceTier;
    // A resumed thread keeps the tier of its last turns, `priority` included.
    return this.appliedSettings.agentOptions?.fastMode === true ||
      (defaultTier !== null && defaultTier !== undefined) ||
      (this.threadResumed && !this.serviceTierSent)
      ? CODEX_DEFAULT_SERVICE_TIER
      : undefined;
  }

  private async startTurn(
    rpc: JsonLineRpc,
    threadId: string,
    turn: TurnContext,
  ): Promise<z.output<typeof TurnStartResult>> {
    const input: ({ type: 'text'; text: string } | { type: 'localImage'; path: string })[] = [];
    const files: string[] = [];
    for (const { path, name, mediaType } of turn.attachments ?? []) {
      files.push(`${JSON.stringify(name)} (${mediaType}): ${JSON.stringify(path)}`);
      if (mediaType.startsWith('image/')) input.push({ type: 'localImage', path });
    }
    const text =
      files.length === 0 ? turn.text : `${turn.text}\n\nAttached files:\n${files.join('\n')}`;
    input.unshift({ type: 'text', text });
    const params = { threadId, input };
    const { model, effort } = this.settings;
    const changed = this.settings !== this.appliedSettings;
    if (!changed) {
      // A model fast by default runs at standard speed while fast mode is off.
      const serviceTier = this.serviceTierSent
        ? undefined
        : this.serviceTierOverride(this.currentModel ?? this.defaultModel ?? undefined);
      const started = await rpc.request(
        'turn/start',
        serviceTier === undefined ? params : { ...params, serviceTier },
        TurnStartResult,
      );
      if (serviceTier !== undefined) this.serviceTierSent = true;
      return started;
    }
    try {
      this.validateSettings(this.settings);
      const effectiveModel =
        model ??
        this.defaultModel ??
        [...this.models.values()].find((row) => row.model.isDefault)?.model.id;
      const modelOverride =
        model ?? (this.appliedSettings.model === null ? undefined : effectiveModel);
      const defaultEffort =
        effectiveModel === this.defaultModel && this.defaultEffort !== null
          ? this.defaultEffort
          : effectiveModel === undefined
            ? undefined
            : this.models.get(effectiveModel)?.defaultEffort;
      const effortOverride =
        effort ??
        (this.appliedSettings.effort !== null || modelOverride !== undefined
          ? defaultEffort
          : undefined);
      if (
        (this.appliedSettings.model !== null && !modelOverride) ||
        (this.appliedSettings.effort !== null && !effortOverride)
      ) {
        throw new Error('Codex did not report the default model or reasoning effort');
      }
      const serviceTier = this.serviceTierOverride(effectiveModel);
      turn.signal.throwIfAborted();
      const started = await rpc.request(
        'turn/start',
        {
          ...params,
          model: modelOverride,
          effort: effortOverride,
          ...(serviceTier === undefined ? {} : { serviceTier }),
        },
        TurnStartResult,
      );
      this.appliedSettings = this.settings;
      if (serviceTier !== undefined) this.serviceTierSent = true;
      if (modelOverride !== undefined) this.currentModel = modelOverride;
      this.ctx.onModelsChanged?.();
      return started;
    } catch (error) {
      // Retry only after local validation or an explicit invalid-params
      // response. Other RPC failures may have happened after the turn started.
      if (error instanceof RpcRequestError && error.error.code !== -32602) throw error;
      turn.signal.throwIfAborted();
      this.settings = this.appliedSettings;
      turn.emit({
        type: 'agent.error',
        payload: {
          turnId: turn.turnId,
          // A local refusal says which setting; Codex's own answer does not.
          message:
            error instanceof RpcRequestError
              ? 'Codex could not apply the requested model settings'
              : `Codex could not apply the requested model settings: ${error instanceof Error ? error.message : String(error)}`,
          code: 'model_unavailable',
          fatal: false,
        },
      });
      return rpc.request('turn/start', params, TurnStartResult);
    }
  }

  private async readRateLimits(rpc: JsonLineRpc): Promise<void> {
    this.reportUsage();
    const revision = this.rateRevision;
    try {
      const result = await rpc.request(
        'account/rateLimits/read',
        {},
        RateLimitResult,
        OPTIONAL_READ_DEADLINE_MS,
      );
      if (this.rpc !== rpc) return;
      const limits = Object.entries(result.rateLimitsByLimitId ?? {});
      const snapshot = new Map<string, CodexRateLimit>(
        limits.length ? limits : [[result.rateLimits.limitId ?? 'codex', result.rateLimits]],
      );
      if (revision !== this.rateRevision) {
        for (const [id, limit] of this.rateLimits)
          snapshot.set(id, mergeRateLimit(snapshot.get(id), limit));
      }
      this.rateLimits = snapshot;
      this.reportUsage();
    } catch {
      // Unavailable quota data does not prevent using the agent.
    }
  }

  private reportUsage(): void {
    if (this.account == null && this.rateLimits.size === 0) return;
    const limits = [...this.rateLimits.entries()].sort(([a], [b]) => a.localeCompare(b));
    const meters: UsageMeter[] = [];
    for (const [id, limit] of limits) {
      for (const slot of ['primary', 'secondary'] as const) {
        const window = limit[slot];
        if (window == null || meters.length === MAX_USAGE_METERS) continue;
        const meter = UsageMeterSchema.safeParse({
          meterId: `${id}/${slot}`,
          label: limit.limitName?.slice(0, 200) ?? null,
          model: limit.normalModelSlug?.slice(0, 200) ?? null,
          windowSeconds: window.windowDurationMins == null ? null : window.windowDurationMins * 60,
          usedPercent: window.usedPercent ?? null,
          resetsAt: window.resetsAt == null ? null : new Date(window.resetsAt * 1000).toISOString(),
          status: null,
        });
        if (meter.success) meters.push(meter.data);
      }
    }
    const plan =
      this.account?.planType ?? limits.find(([, limit]) => limit.planType != null)?.[1].planType;
    this.ctx.emit?.({
      type: 'usage.updated',
      payload: {
        driver: 'codex',
        accountLabel: this.account?.email?.slice(0, 320) ?? null,
        planLabel: plan?.slice(0, 200) ?? null,
        meters,
      },
    });
  }

  private async pollTerminals(): Promise<void> {
    const rpc = this.rpc;
    const threadId = this.threadId;
    if (rpc === null || threadId === null || this.polling || this.ctx.emit === undefined) return;
    this.polling = true;
    const revision = this.terminalRevision;
    try {
      const terminals = new Map<string, CodexTerminal>();
      let cursor: string | null = null;
      for (let page = 0; page < MAX_TERMINAL_PAGES; page++) {
        const result: z.infer<typeof BackgroundTerminals> = await rpc.request(
          'thread/backgroundTerminals/list',
          {
            threadId,
            cursor,
            limit: TERMINAL_PAGE_SIZE,
          },
          BackgroundTerminals,
          OPTIONAL_READ_DEADLINE_MS,
        );
        for (const terminal of result.data) terminals.set(terminal.itemId, terminal);
        cursor = result.nextCursor ?? null;
        if (cursor === null) break;
      }
      if (this.rpc !== rpc || revision !== this.terminalRevision) return;
      for (const [taskId, terminal] of terminals) {
        if (this.terminals.has(taskId)) continue;
        this.terminals.set(taskId, terminal);
        this.ctx.emit({
          type: 'task.started',
          payload: {
            taskId,
            toolCallId: terminal.itemId,
            turnId: this.terminalTurns.get(terminal.itemId)?.turnId ?? null,
            kind: 'shell',
            title: terminal.command,
            command: terminal.command,
            canStop: true,
          },
        });
      }
      if (cursor !== null) return;
      for (const taskId of this.terminals.keys()) {
        if (terminals.has(taskId) || this.terminating.has(taskId)) continue;
        // The list reports only live processes. A disappearance has no exit status.
        this.endTerminal(taskId, null);
      }
    } catch {
      // Unavailable or incomplete polls leave existing tasks intact.
    } finally {
      this.polling = false;
    }
  }

  private endTerminal(taskId: string, exitCode: number | null): void {
    const pending = this.terminating.get(taskId);
    if (pending !== undefined) {
      if (exitCode !== null) pending.exitCode = exitCode;
      return;
    }
    if (!this.terminals.delete(taskId)) return;
    this.terminalRevision++;
    this.ctx.emit?.({
      type: 'task.ended',
      payload: {
        taskId,
        exitCode,
        commandId: null,
        summary: null,
        status: exitCode === null ? 'lost' : exitCode === 0 ? 'completed' : 'failed',
      },
    });
  }

  async stopTask(taskId: string): Promise<void> {
    const rpc = this.rpc;
    const threadId = this.threadId;
    const terminal = this.terminals.get(taskId);
    if (rpc === null || threadId === null || terminal === undefined)
      throw new Error('Codex terminal is unavailable');
    const pending: { exitCode?: number } = {};
    this.terminating.set(taskId, pending);
    try {
      const result = await rpc.request(
        'thread/backgroundTerminals/terminate',
        {
          threadId,
          processId: terminal.processId,
        },
        Terminated,
        TERMINAL_STOP_DEADLINE_MS,
      );
      if (!result.terminated) throw new Error('Codex could not stop the terminal');
      this.terminalRevision++;
      this.terminals.delete(taskId);
    } finally {
      this.terminating.delete(taskId);
      if (pending.exitCode !== undefined) this.endTerminal(taskId, pending.exitCode);
    }
  }

  async runTurn(turn: TurnContext): Promise<TurnResult> {
    this.throwIfFatal();
    turn.signal.throwIfAborted();
    const rpc = this.rpc;
    const threadId = this.threadId;
    if (rpc === null || threadId === null) throw new Error('Codex session is not open');
    if (!this.loggedIn) {
      await this.login(rpc, turn);
      turn.signal.throwIfAborted();
      if (this.ctx.emit !== undefined) {
        this.account = (await rpc.request('account/read', {}, AccountResult)).account;
        void this.readRateLimits(rpc);
      }
      await this.refreshModels(rpc);
      turn.signal.throwIfAborted();
      this.throwIfFatal();
    }
    const state: CodexTurn = new CodexTurn(turn, (item) => {
      if (item.type !== 'commandExecution') return;
      this.terminalTurns.set(item.id, { turnId: turn.turnId, agentTurnId: state.codexTurnId });
      if (this.terminalTurns.size > 1000) {
        const oldest = this.terminalTurns.keys().next().value;
        if (oldest !== undefined) this.terminalTurns.delete(oldest);
      }
      if (item.exitCode != null) this.endTerminal(item.id, item.exitCode);
    });
    this.turn = state;
    const onAbort = (): void => {
      if (state.codexTurnId !== null) {
        void rpc
          .request('turn/interrupt', { threadId, turnId: state.codexTurnId }, EmptyResult)
          .catch(() => undefined);
      }
    };
    turn.signal.addEventListener('abort', onAbort, { once: true });
    try {
      const started = await this.startTurn(rpc, threadId, turn);
      state.codexTurnId = started.turn.id;
      state.flushEarlyMessages();
      if (turn.signal.aborted) onAbort();
      const finished = await state.completed;
      if ('code' in finished) throw new RpcRequestError('turn/completed', finished);
      state.finishOpenTools();
      switch (finished.status) {
        case 'completed':
          return { stopReason: 'end_turn', usage: state.usage };
        case 'interrupted':
          return { stopReason: 'cancelled', usage: null };
        default:
          return state.reportFailure(finished.error?.message, finished.error?.codexErrorInfo);
      }
    } catch (error) {
      state.finishOpenTools();
      if (this.fatal !== null) throw this.fatal;
      const failure = agentFailure('codex', error, this.process);
      if (this.rpc !== rpc || turn.signal.aborted) throw failure;
      return state.reportFailure(failure.message);
    } finally {
      turn.signal.removeEventListener('abort', onAbort);
      this.turn = null;
      state.flushEarlyMessages();
      void this.pollTerminals();
    }
  }

  async close(): Promise<void> {
    clearInterval(this.terminalPoll);
    const rpc = this.rpc;
    this.rpc = null;
    rpc?.close();
    this.stopping ??= this.process?.stop() ?? Promise.resolve();
    await this.stopping;
  }

  /**
   * Checks for a disconnect racing startup or happening between turns.
   *
   * @throws FatalDriverError when the app-server connection was lost.
   */
  throwIfFatal(): void {
    if (this.fatal !== null) throw this.fatal;
  }

  /**
   * Device-code login with the user's ChatGPT account, shown in the session.
   * Abort and transport closure end the wait even before the login ID arrives.
   *
   * @param rpc - App-server connection.
   * @param turn - Turn that needs the login (to show the code and honour cancel).
   */
  private async login(rpc: JsonLineRpc, turn: TurnContext): Promise<void> {
    const stopped = new Promise<never>((_resolve, reject) => {
      this.rejectLogin = reject;
    });
    const cancelled = new Error('Codex login failed: turn cancelled');
    using _abort = addAbortListener(turn.signal, () => {
      this.rejectLogin?.(cancelled);
    });
    const starting = rpc.request(
      'account/login/start',
      { type: 'chatgptDeviceCode' },
      DeviceCodeResult,
    );
    let loginId: string | undefined;
    let timer: NodeJS.Timeout | undefined;
    try {
      const started = await Promise.race([starting, stopped]);
      if (turn.signal.aborted) throw cancelled;
      loginId = started.loginId;
      const completed = new Promise<{ success: boolean; error: string | null }>((resolve) => {
        this.loginWaiters.set(started.loginId, (success, error) => {
          resolve({ success, error });
        });
      });
      timer = setTimeout(() => {
        this.rejectLogin?.(new Error('Codex login failed: login timed out'));
      }, LOGIN_TIMEOUT_MS);
      turn.emit({
        type: 'assistant.delta',
        payload: {
          turnId: turn.turnId,
          messageId: `${turn.turnId}-login`,
          text:
            `Codex is not logged in. Open ${started.verificationUrl} and enter the code ` +
            `${started.userCode} to sign in with your ChatGPT account. ` +
            'The turn continues once you are logged in.\n\n',
        },
      });
      const result = await Promise.race([completed, stopped]);
      if (!result.success) {
        throw new Error(`Codex login failed: ${result.error ?? 'unknown error'}`);
      }
      this.loggedIn = true;
    } catch (error) {
      // An aborted start can still return a device code. Cancel by ID when it does.
      void starting
        .then(({ loginId }) =>
          rpc.request(
            'account/login/cancel',
            { loginId },
            z.object({ status: z.enum(['canceled', 'notFound']) }),
          ),
        )
        .catch(() => undefined);
      throw this.fatal ?? error;
    } finally {
      clearTimeout(timer);
      if (loginId !== undefined) this.loginWaiters.delete(loginId);
      this.rejectLogin = null;
    }
  }

  private onNotification(method: string, params: unknown, bytes: number): void {
    if (method === 'account/login/completed') {
      const parsed = LoginCompleted.safeParse(params);
      if (parsed.success && parsed.data.loginId != null) {
        this.loginWaiters.get(parsed.data.loginId)?.(
          parsed.data.success,
          parsed.data.error ?? null,
        );
      }
      return;
    }
    if (method === 'account/rateLimits/updated') {
      const update = RateLimitUpdate.safeParse(params).data?.rateLimits;
      if (update === undefined) return;
      const id = update.limitId ?? 'codex';
      this.rateRevision++;
      this.rateLimits.set(id, mergeRateLimit(this.rateLimits.get(id), update));
      this.reportUsage();
      return;
    }
    // A background execution can report its final item after its own turn closed.
    if (method === 'item/completed') {
      const ended = TurnScope.extend({ item: Item }).safeParse(params).data;
      if (
        ended?.threadId === this.threadId &&
        ended.item.type === 'commandExecution' &&
        ended.item.exitCode != null
      ) {
        const originatingTurn = this.terminalTurns.get(ended.item.id);
        // Current-turn messages still go through the checked early-message queue.
        if (
          originatingTurn?.agentTurnId === ended.turnId &&
          originatingTurn.turnId !== this.turn?.turn.turnId
        ) {
          this.endTerminal(ended.item.id, ended.item.exitCode);
        }
      }
    }
    const state = this.turn;
    if (state === null) return;
    const notification = TurnNotification.safeParse({ method, params });
    if (!notification.success || notification.data.params.threadId !== this.threadId) return;
    const message = notification.data;
    const turnId =
      message.method === 'turn/completed' ? message.params.turn.id : message.params.turnId;
    if (
      !state.afterStart(bytes, () => {
        if (this.turn === state && state.matches(turnId)) state.onNotification(message);
      })
    ) {
      state.finish(EARLY_TURN_OVERFLOW);
      this.rpc?.close(EARLY_TURN_OVERFLOW);
    }
  }

  private async onRequest(method: string, params: unknown, bytes: number): Promise<unknown> {
    if (
      method !== 'item/commandExecution/requestApproval' &&
      method !== 'item/fileChange/requestApproval'
    ) {
      throw new RpcRequestError(method, { code: -32601, message: `${method} is not supported` });
    }
    const parsed = (
      method === 'item/commandExecution/requestApproval' ? CommandApproval : Approval
    ).safeParse(params);
    if (!parsed.success) {
      throw new RpcRequestError(method, { code: -32602, message: 'invalid approval parameters' });
    }
    const approval = parsed.data;
    const state = this.turn;
    if (state === null || approval.threadId !== this.threadId) return { decision: 'cancel' };
    return new Promise((resolve) => {
      if (
        !state.afterStart(bytes, () => {
          if (this.turn !== state || !state.matches(approval.turnId) || state.turn.signal.aborted) {
            resolve({ decision: 'cancel' });
            return;
          }
          resolve(this.approve(state, method, approval));
        })
      ) {
        state.finish(EARLY_TURN_OVERFLOW);
        this.rpc?.close(EARLY_TURN_OVERFLOW);
        resolve({ decision: 'cancel' });
      }
    });
  }

  private async approve(
    state: CodexTurn,
    method: string,
    approval: z.infer<typeof CommandApproval>,
  ): Promise<{ decision: string }> {
    const { itemId, command, reason, turnId } = approval;
    const fileChange = method === 'item/fileChange/requestApproval';
    try {
      const item: CodexItem = {
        type: fileChange ? 'fileChange' : 'commandExecution',
        id: itemId,
        command: command ?? undefined,
      };
      state.ensureTool(item);
      const answer = await state.turn.requestPermission({
        toolCallId: itemId,
        title: fileChange ? 'Apply file changes' : toolTitle(item),
        description: reason ?? null,
        options: APPROVAL_OPTIONS,
      });
      if (this.turn !== state || !state.matches(turnId) || state.turn.signal.aborted) {
        return { decision: 'cancel' };
      }
      // Re-check against the offered options: only an option that agrees with
      // the decision is sent; anything else declines.
      const choice = choosePermissionOption(APPROVAL_OPTIONS, answer.decision, answer.optionId);
      return { decision: choice.optionId ?? 'decline' };
    } catch {
      return { decision: 'cancel' };
    }
  }
}

/** Translates the notifications of one Codex turn into protocol events. */
class CodexTurn {
  codexTurnId: string | null = null;
  private failureNotice: z.infer<typeof TurnError> | null = null;

  reportFailure(message: string | undefined, info?: unknown): TurnResult {
    const detail = message ?? this.failureNotice?.message ?? 'Codex turn failed';
    const code =
      codexAuthCode(detail, info) ??
      (this.failureNotice === null
        ? null
        : codexAuthCode(this.failureNotice.message, this.failureNotice.codexErrorInfo));
    this.turn.emit({
      type: 'agent.error',
      payload: { turnId: this.turn.turnId, message: detail, code, fatal: false },
    });
    return { stopReason: 'error', usage: null };
  }

  /** Whole-turn usage from cumulative snapshots, discarded on interruption. */
  usage: TurnResult['usage'] = null;
  private usageBaseline: TurnResult['usage'] = null;
  private finished = false;
  private resolveCompleted: (result: TurnInfo | RpcError) => void = () => undefined;
  /** Resolves with the final turn or with a connection failure. */
  readonly completed: Promise<TurnInfo | RpcError>;
  private readonly earlyMessages: (() => void)[] = [];
  private earlyBytes = 0;
  private readonly streamedMessages = new Set<string>();
  private readonly openTools = new Map<
    string,
    { details: ToolDetails; output: ToolOutput; item: CodexItem }
  >();
  private readonly announcedTools = new Set<string>();

  constructor(
    readonly turn: TurnContext,
    private readonly onTool: (item: CodexItem) => void,
  ) {
    this.completed = new Promise((resolve) => {
      this.resolveCompleted = resolve;
    });
  }

  /**
   * Runs the message once the RPC reply identifies the turn.
   *
   * @param bytes - Encoded message size for the early-message limit.
   * @param deliver - Checks the active turn and dispatches the message.
   * @returns Whether the message was handled or queued within the limits.
   */
  afterStart(bytes: number, deliver: () => void): boolean {
    if (this.finished || this.codexTurnId !== null) {
      deliver();
      return true;
    }
    if (
      this.earlyMessages.length >= MAX_EARLY_TURN_MESSAGES ||
      this.earlyBytes + bytes > MAX_EARLY_TURN_BYTES
    ) {
      return false;
    }
    this.earlyMessages.push(deliver);
    this.earlyBytes += bytes;
    return true;
  }

  /** Delivers queued messages after start succeeds, or cancels them after it fails. */
  flushEarlyMessages(): void {
    this.earlyBytes = 0;
    for (const deliver of this.earlyMessages.splice(0)) deliver();
  }

  /**
   * Checks whether a message belongs to this turn while it is active.
   *
   * @param turnId - Codex turn ID from the message.
   * @returns Whether the message belongs to the acknowledged, unfinished turn.
   */
  matches(turnId: string): boolean {
    return !this.finished && turnId === this.codexTurnId;
  }

  /**
   * Settles the turn and closes it to additional messages.
   *
   * @param result - The terminal turn payload or the transport failure.
   */
  finish(result: TurnInfo | RpcError): void {
    if (this.finished) return;
    this.finished = true;
    this.resolveCompleted(result);
  }

  onNotification({ method, params }: z.infer<typeof TurnNotification>): void {
    const turnId = this.turn.turnId;
    switch (method) {
      case 'item/agentMessage/delta': {
        const { itemId, delta } = params;
        this.streamedMessages.add(itemId);
        this.emitText('assistant.delta', itemId, delta);
        return;
      }
      case 'item/reasoning/summaryTextDelta':
      case 'item/reasoning/textDelta': {
        const index =
          method === 'item/reasoning/summaryTextDelta' ? params.summaryIndex : params.contentIndex;
        this.emitText(
          'reasoning.delta',
          params.itemId,
          params.delta,
          JSON.stringify([method, params.itemId, index ?? 0]),
        );
        return;
      }
      case 'item/started':
        this.onTool(params.item);
        this.ensureTool(params.item);
        return;
      case 'item/completed': {
        const { item } = params;
        if (item.type === 'agentMessage' && !this.streamedMessages.has(item.id)) {
          this.emitText('assistant.delta', item.id, item.text);
        }
        this.onTool(item);
        if (toolKind(item.type) !== null) {
          this.ensureTool(item);
          if (this.openTools.has(item.id)) this.emitResult(item);
        }
        return;
      }
      case 'item/commandExecution/outputDelta':
        if (this.openTools.get(params.itemId)?.item.type === 'commandExecution') {
          this.openTools.get(params.itemId)?.output.add(params.delta);
        }
        return;
      case 'item/fileChange/patchUpdated':
        this.ensureTool({ type: 'fileChange', id: params.itemId, changes: params.changes });
        return;
      case 'turn/plan/updated':
        this.turn.emit({
          type: 'plan.updated',
          payload: {
            turnId,
            planId: DEFAULT_PLAN_ID,
            explanation: params.explanation ?? null,
            entries: params.plan.slice(0, MAX_PLAN_ENTRIES).map(({ step, status }) => ({
              content: step,
              status: status === 'inProgress' ? 'in_progress' : status,
              priority: null,
            })),
          },
        });
        return;
      case 'error': {
        if (!params.willRetry) this.failureNotice = params.error;
        return;
      }
      case 'thread/tokenUsage/updated':
        this.recordUsage(params.tokenUsage);
        return;
      case 'turn/completed':
        this.finish(params.turn);
        return;
    }
  }

  /**
   * Infers pre-turn usage from the first valid snapshot's total minus its
   * latest response. Subsequent totals use the same baseline, so repeated
   * snapshots contribute no extra tokens.
   * @param payload - Token usage update for this turn from the app server.
   */
  private recordUsage(payload: unknown): void {
    const snapshot = CodexTokenUsage.safeParse(payload).data;
    if (snapshot === undefined) return;
    const { total, last } = snapshot;
    if (total.inputTokens < last.inputTokens || total.outputTokens < last.outputTokens) return;
    const baseline = this.usageBaseline ?? {
      inputTokens: total.inputTokens - last.inputTokens,
      outputTokens: total.outputTokens - last.outputTokens,
    };
    const inputTokens = total.inputTokens - baseline.inputTokens;
    const outputTokens = total.outputTokens - baseline.outputTokens;
    if (
      inputTokens < (this.usage?.inputTokens ?? 0) ||
      outputTokens < (this.usage?.outputTokens ?? 0)
    ) {
      return;
    }
    this.usageBaseline = baseline;
    this.usage = { inputTokens, outputTokens };
  }

  /**
   * Emits `tool.call` for an item that represents a tool, once.
   *
   * @param item - Codex item.
   */
  ensureTool(item: CodexItem): void {
    const kind = toolKind(item.type);
    if (kind === null) return;
    const turnId = this.turn.turnId;
    const toolCallId = item.id;
    const previous = this.openTools.get(item.id);
    if (previous !== undefined) {
      const merged = { ...previous.item, ...item };
      const details = codexToolDetails(merged);
      if (!isDeepStrictEqual(previous.details, details)) {
        this.turn.emit({ type: 'tool.updated', payload: { turnId, toolCallId, ...details } });
      }
      previous.item = merged;
      previous.details = details;
      return;
    }
    if (this.announcedTools.has(item.id)) return;
    this.announcedTools.add(item.id);
    const details = codexToolDetails(item);
    this.openTools.set(item.id, { details, output: new ToolOutput(), item });
    this.turn.emit({
      type: 'tool.call',
      payload: {
        turnId,
        toolCallId,
        name: item.tool ?? item.type,
        kind,
        ...details,
        title: toolTitle(item),
        input: toolInput(item),
      },
    });
  }

  /** Closes tools still open when the turn ends. */
  finishOpenTools(): void {
    for (const [id, state] of this.openTools) {
      this.emitResult({
        ...state.item,
        id,
        status: 'failed',
        aggregatedOutput: 'No result: the turn ended',
      });
    }
  }

  private emitResult(item: CodexItem): void {
    const state = this.openTools.get(item.id);
    this.openTools.delete(item.id);
    const mcp = item.type === 'mcpToolCall' ? McpToolResult.safeParse(item.result).data : undefined;
    const failed = item.status === 'failed' || item.status === 'declined' || mcp?.isError === true;
    const changes = item.changes ?? state?.item.changes ?? [];
    let output = item.aggregatedOutput ?? '';
    if (item.type === 'fileChange') output = changes.map((change) => change.diff).join('\n');
    if (item.type === 'mcpToolCall') {
      output =
        McpToolError.safeParse(item.error).data?.message ??
        (mcp === undefined ? '' : JSON.stringify(mcp));
    }
    if (item.status === 'declined' && output === '') output = 'Declined';
    const result =
      item.aggregatedOutput == null && state !== undefined
        ? state.output.result(output)
        : { output };
    this.turn.emit({
      type: 'tool.result',
      payload: {
        turnId: this.turn.turnId,
        toolCallId: item.id,
        status: failed ? 'failed' : 'completed',
        ...result,
        ...(item.exitCode == null ? {} : { exitCode: item.exitCode }),
        ...(!failed && changes.length > 0 ? { files: fileLineCounts(changes) } : {}),
      },
    });
  }

  private emitText(
    type: 'assistant.delta' | 'reasoning.delta',
    messageId: string,
    text: unknown,
    writerId = messageId,
  ): void {
    if (typeof text !== 'string' || text === '') return;
    this.turn.emit({ type, payload: { turnId: this.turn.turnId, messageId, text } }, writerId);
  }
}

function mergeRateLimit(
  before: CodexRateLimit | undefined,
  update: CodexRateLimit,
): CodexRateLimit {
  return {
    limitId: update.limitId ?? before?.limitId,
    limitName: update.limitName ?? before?.limitName,
    normalModelSlug: update.normalModelSlug ?? before?.normalModelSlug,
    planType: update.planType ?? before?.planType,
    primary: mergeWindow(before?.primary, update.primary),
    secondary: mergeWindow(before?.secondary, update.secondary),
  };
}

function mergeWindow(
  before: z.infer<typeof RateWindow> | null | undefined,
  update: z.infer<typeof RateWindow> | null | undefined,
) {
  if (update == null) return before;
  return {
    usedPercent: update.usedPercent ?? before?.usedPercent,
    windowDurationMins: update.windowDurationMins ?? before?.windowDurationMins,
    resetsAt: update.resetsAt ?? before?.resetsAt,
  };
}

function codexToolDetails(item: CodexItem): ToolDetails {
  const values =
    item.changes?.flatMap(({ path, kind }) => (kind?.movePath ? [path, kind.movePath] : [path])) ??
    item.commandActions?.flatMap(({ path }) => (path == null ? [] : [path]));
  const paths =
    values === undefined
      ? undefined
      : [...new Set(values)].slice(0, MAX_TOOL_PATHS).flatMap((path) => {
          const parsed = ToolPathSchema.safeParse({ path, line: null });
          return parsed.success ? [parsed.data] : [];
        });
  return { title: toolTitle(item), input: toolInput(item), command: item.command, paths };
}

function fileLineCounts(changes: z.infer<typeof FileChange>[]): ToolFileLines[] {
  return changes.slice(0, MAX_TOOL_PATHS).flatMap(({ path, diff, kind }) => {
    if (!ToolPathSchema.safeParse({ path, line: null }).success) return [];
    if (kind?.type === 'add' || kind?.type === 'delete') {
      const lines = diff === '' ? 0 : diff.split('\n').length - Number(diff.endsWith('\n'));
      return [
        {
          path,
          added: kind.type === 'add' ? lines : 0,
          removed: kind.type === 'delete' ? lines : 0,
        },
      ];
    }
    let inHunk = false;
    let added = 0;
    let removed = 0;
    for (const line of diff.split('\n')) {
      if (line.startsWith('@@ ')) inHunk = true;
      if (inHunk && line.startsWith('+')) added++;
      if (inHunk && line.startsWith('-')) removed++;
    }
    return [{ path, added: inHunk ? added : null, removed: inHunk ? removed : null }];
  });
}

function toolKind(type: string): ToolKind | null {
  switch (type) {
    case 'commandExecution':
      return 'execute';
    case 'fileChange':
      return 'edit';
    case 'webSearch':
      return 'fetch';
    case 'mcpToolCall':
      return 'other';
    default:
      return null;
  }
}

function toolTitle(item: CodexItem): string {
  switch (item.type) {
    case 'commandExecution':
      return item.command === undefined ? 'Run a command' : `Run \`${item.command}\``;
    case 'fileChange': {
      const paths = (item.changes ?? []).map((change) => change.path);
      return paths.length === 0 ? 'Edit files' : `Edit ${paths.join(', ')}`;
    }
    case 'webSearch':
      return item.query === undefined ? 'Web search' : `Search the web for "${item.query}"`;
    default:
      return item.tool === undefined ? 'Tool call' : `${item.server ?? 'mcp'}: ${item.tool}`;
  }
}

function toolInput(item: CodexItem): unknown {
  switch (item.type) {
    case 'commandExecution':
      return { command: item.command ?? null, cwd: item.cwd ?? null };
    case 'fileChange':
      return { paths: (item.changes ?? []).map((change) => change.path) };
    case 'mcpToolCall':
      return item.arguments ?? null;
    case 'webSearch':
      return { query: item.query ?? null };
    default:
      return null;
  }
}

function codexAuthCode(message: string, info: unknown): string | null {
  if (
    /\b(?:refresh token (?:has expired|was revoked|was already used)|unexpected status 401|401 Unauthorized)\b/i.test(
      message,
    )
  )
    return AGENT_AUTH_EXPIRED;
  if (
    info === 'unauthorized' ||
    /\b(?:log out and sign in again|please sign in again)\b/i.test(message)
  )
    return AGENT_AUTH_EXPIRED;
  return /\b(?:not logged in|run `?codex login)\b/i.test(message) ? AGENT_AUTH_MISSING : null;
}
