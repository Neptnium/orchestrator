import { addAbortListener } from 'node:events';
import { constants } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { open, readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import * as acp from '@agentclientprotocol/sdk/unstable';
import {
  AGENT_AUTH_EXPIRED,
  AGENT_AUTH_MISSING,
  AGENT_DRIVER_DEFINITIONS,
  AGENT_EFFORTS,
  AGENT_OPTION_LABELS,
  AgentModelSchema,
  AUTO_COMPACT_WINDOW_TOKENS,
  AUTO_COMPACT_WINDOWS,
  choosePermissionOption,
  DEFAULT_PLAN_ID,
  DEFAULT_SETTING_LABEL,
  hasFixedAutoCompactWindow,
  MAX_PLAN_ENTRIES,
  LocalIdSchema,
  MAX_TOOL_PATHS,
  MAX_USAGE_METERS,
  PlanEntrySchema,
  TaskKindSchema,
  ToolPathSchema,
  UsageMeterSchema,
  UsageMeterStatusSchema,
  type ToolFileLines,
  type UsageMeter,
  MAX_AGENT_MODELS,
  ModelIdSchema,
  type AgentEffort,
  type AgentModel,
  type AgentModelOptions,
  type AgentOptionName,
  type AgentOptions,
  type ApprovalMode,
  type AutoCompactWindow,
  type EventPayload,
  cutToLength,
  MAX_ACTION_REFUSAL_REASON_LENGTH,
} from '@app/protocol';
import { CHILD_TLS_ENV_NAMES } from '../connection/runner-tls.js';
import { AgentProcess, agentEnvironment, agentFailure } from './agent-process.js';
import {
  AgentOptionsRefusedError,
  type AgentDriver,
  type AgentSession,
  type ApprovalDecider,
  type AgentModelCatalog,
  type AgentSettings,
  type DriverSessionContext,
  type PermissionDecision,
  type StopReason,
  type TurnContext,
  type TurnResult,
  FatalDriverError,
} from './agent-driver.js';
import { resolveMcpServers } from './project-mcp.js';
import { RUNNER_VERSION } from '../version.js';
import { secrets } from '../secrets.js';
import { readImageSize } from './image-size.js';
import { replacementLines, ToolOutput } from './timeline-details.js';
import { sliceText } from '../session/event-bounds.js';

/** Executable of the Claude Code ACP adapter installed in the agents image. */
export const CLAUDE_ACP_COMMAND = 'claude-agent-acp';

/**
 * Environment that keeps Claude Code quiet and stable in an unattended
 * container (documented Claude Code variables).
 */
export const CLAUDE_CONTAINER_ENV: Readonly<Record<string, string>> = {
  DISABLE_AUTOUPDATER: '1',
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
};

/**
 * Permission mode every session is switched to after `session/new`.
 *
 * @remarks
 * Without a configured mode the adapter starts in `auto`, where a classifier
 * approves actions without asking. The driver opens every session in
 * `default` ("Manual": every tool that changes something asks for
 * permission), and leaves it only for {@link CLAUDE_AUTO_MODE} in a turn
 * whose approval mode is `auto` (see `applyApprovalMode`).
 */
export const CLAUDE_PERMISSION_MODE = 'default';

/**
 * Claude Code's auto mode: a classifier approves or denies each action and
 * asks the client when it cannot decide (SDK 0.3.355, `PermissionMode`).
 * Used behind the session's `auto` approval mode where the catalog offers
 * it and the model supports it.
 */
export const CLAUDE_AUTO_MODE = 'auto';

/**
 * The mode adapter 0.119.2 puts a session in when auto is asked for, or the
 * model changes in auto, on a model without auto mode: edits with no check.
 * Never left active: the driver goes back to Manual.
 */
const AUTO_MODE_FALLBACK = 'acceptEdits';

/**
 * Modes a running session may be in: Manual, and plan (read-only, stricter
 * than Manual; Claude Code enters it after the user approves EnterPlanMode
 * and leaves it through an ExitPlanMode request). Auto is accepted only
 * while the session's approval mode asks for it. Any other mode would let
 * actions run without approval.
 */
const ACCEPTED_MODES: ReadonlySet<string> = new Set([CLAUDE_PERMISSION_MODE, 'plan']);

const CLAUDE_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const CLAUDE_TEXT_RESOURCE_TYPES = new Set([
  'application/json',
  'application/xml',
  'application/javascript',
  'application/typescript',
  'application/x-yaml',
  'application/yaml',
  'application/toml',
  'application/x-sh',
  'application/sql',
  'application/graphql',
]);

// Bound base64 expansion, request size, and text context before reading files.
// Larger files remain accessible through an ACP link to the verified local copy.
// 3 MiB is 4 MiB of base64, under the smallest per-image limit (5 MB on Bedrock).
const MAX_INLINE_FILE_BYTES = 3 * 1024 * 1024;
const MAX_INLINE_PROMPT_BYTES = 12 * 1024 * 1024;
const MAX_INLINE_TEXT_FILE_BYTES = 32 * 1024;
const MAX_INLINE_TEXT_PROMPT_BYTES = 64 * 1024;
// Inline files stay in the conversation and are resent with every later
// request, so the whole session gets no more than one prompt could carry
// (16 MiB of base64, under the smallest documented request limit, 20 MB).
const MAX_INLINE_SESSION_BYTES = MAX_INLINE_PROMPT_BYTES;
// Above 20 image and document blocks in one request, history included, the
// API applies a stricter per-image dimension limit to every image.
const MAX_INLINE_SESSION_VISUALS = 20;
// The API's documented maximum width and height of an image.
const MAX_INLINE_IMAGE_PIXELS = 8000;

/** What a session may still embed inline, for its whole conversation. */
/** Remaining ACP attachment budget for a conversation. */
export interface InlineBudget {
  /** Bytes of files. */
  bytes: number;
  /** Image and PDF blocks. */
  visuals: number;
}

/**
 * Builds the ACP prompt of a turn: the text, then each attachment embedded
 * when it fits the file, prompt and session budgets, else linked.
 * @param turn - The turn and its verified attachments.
 * @param session - Remaining session budget, charged for what is embedded.
 * @param capabilities - Attachment types the peer can accept.
 * @returns The prompt blocks.
 */
export async function promptBlocks(
  turn: TurnContext,
  session: InlineBudget,
  capabilities?: acp.PromptCapabilities,
): Promise<acp.ContentBlock[]> {
  const prompt: acp.ContentBlock[] = [{ type: 'text', text: turn.text }];
  let remainingBytes = MAX_INLINE_PROMPT_BYTES;
  let remainingTextBytes = MAX_INLINE_TEXT_PROMPT_BYTES;
  for (const { path, name, size, mediaType } of turn.attachments ?? []) {
    const uri = pathToFileURL(path).href;
    const mimeType = mediaType === 'image/jpg' ? 'image/jpeg' : mediaType;
    prompt.push({ type: 'text', text: `Attached file ${JSON.stringify(name)}` });
    const image = CLAUDE_IMAGE_TYPES.has(mimeType);
    const text =
      CLAUDE_TEXT_RESOURCE_TYPES.has(mimeType) ||
      mimeType.startsWith('text/') ||
      /\+(json|xml)$/.test(mimeType);
    const visual = image || mimeType === 'application/pdf';
    const fileBudget = text
      ? Math.min(MAX_INLINE_TEXT_FILE_BYTES, remainingTextBytes)
      : MAX_INLINE_FILE_BYTES;
    const link = (): void => {
      if (capabilities === undefined)
        prompt.push({ type: 'resource_link', name, size, mimeType, uri });
      else
        prompt.push({
          type: 'text',
          text: `The verified local copy is at ${JSON.stringify(path)}`,
        });
    };
    if (
      !(visual || text) ||
      (capabilities !== undefined &&
        (image ? !capabilities.image : !text || !capabilities.embeddedContext)) ||
      size > fileBudget ||
      size > Math.min(remainingBytes, session.bytes) ||
      (visual && session.visuals <= 0)
    ) {
      link();
      continue;
    }
    const bytes = await readFile(path, { signal: turn.signal });
    if (image) {
      // An image the API cannot take would stay in the history and fail every later request.
      const dimensions = readImageSize(bytes, mimeType);
      if (
        dimensions === null ||
        dimensions.width > MAX_INLINE_IMAGE_PIXELS ||
        dimensions.height > MAX_INLINE_IMAGE_PIXELS
      ) {
        link();
        continue;
      }
    }
    const blob = bytes.toString('base64');
    if (image) prompt.push({ type: 'image', data: blob, mimeType, uri });
    else if (capabilities !== undefined && text) {
      prompt.push({ type: 'resource', resource: { text: bytes.toString('utf8'), mimeType, uri } });
    } else prompt.push({ type: 'resource', resource: { blob, mimeType, uri } });
    remainingBytes -= size;
    session.bytes -= size;
    if (visual) session.visuals -= 1;
    if (text) remainingTextBytes -= size;
  }
  return prompt;
}

/** Where the ACP connection of a session comes from. */
export type AcpTarget = acp.Stream | acp.AgentApp;

/** Options of {@link ClaudeCodeDriver}. */
export interface ClaudeCodeDriverOptions {
  /**
   * Opens the ACP connection for a session. Defaults to spawning
   * {@link CLAUDE_ACP_COMMAND} in the workdir. Tests pass an in-process agent.
   */
  connect?: (workdir: string) => { target: AcpTarget; process: AgentProcess | null };
  /** Environment the agent process inherits (default `process.env`). */
  env?: NodeJS.ProcessEnv;
  /**
   * Claude Code's configuration directory (`CLAUDE_CONFIG_DIR`): the agent
   * account's credential volume, where `claude auth login` left its
   * credentials. Claude Code's default (`~/.claude`) when absent.
   */
  configDir?: string;
}

const ACP_OPTIONAL_REQUEST = {
  stopWaitingOnCancel: true,
};

const TaskUpdate = z.discriminatedUnion('sessionUpdate', [
  z.object({
    sessionUpdate: z.literal('async_task_spawned'),
    asyncTaskId: LocalIdSchema,
    name: z.string(),
    description: z.string().optional(),
    taskType: z.string(),
    toolCallId: LocalIdSchema.optional(),
    canStop: z.boolean(),
  }),
  z.object({
    sessionUpdate: z.literal('async_task_progress'),
    asyncTaskId: LocalIdSchema,
    description: z.string().optional(),
    summary: z.string().optional(),
  }),
  z.object({
    sessionUpdate: z.literal('async_task_state_update'),
    asyncTaskId: LocalIdSchema,
    state: z.enum(['running', 'completed', 'failed', 'stopped']),
    summary: z.string().optional(),
  }),
]);

const TaskNotification = z.object({ sessionId: LocalIdSchema, update: TaskUpdate });
const TASK_UPDATE_METHOD = '_session/async_task/update';

const ToolMeta = z.object({
  claudeCode: z.object({ toolName: z.string() }).optional(),
  terminal_output: z.object({ data: z.string() }).optional(),
  terminal_output_delta: z.object({ data: z.string() }).optional(),
});
const ShellInput = z.object({ command: z.string().optional(), description: z.string().optional() });

type ToolKind = EventPayload<'tool.call'>['kind'];

/**
 * The variables that point Claude Code at the model gateway.
 *
 * @remarks
 * `ANTHROPIC_BASE_URL` is where Claude Code sends `/v1/messages`; the
 * credential's `ANTHROPIC_AUTH_TOKEN` goes as `Authorization: Bearer`
 * (code.claude.com/docs/en/llm-gateway-connect.md). Set last, over any
 * project variable of the same name.
 *
 * @param gateway - The session's gateway, if any.
 * @returns The variables; none without a gateway for the Anthropic API.
 */
export function claudeGatewayEnvironment(
  gateway: DriverSessionContext['modelGateway'],
): Record<string, string> {
  return gateway?.api === 'anthropic' ? { ANTHROPIC_BASE_URL: gateway.baseUrl } : {};
}

/**
 * {@link AgentDriver} for Claude Code, driven over the Agent Client Protocol
 * through the `claude-agent-acp` adapter.
 *
 * @remarks
 * Authentication: the adapter's bundled Claude Code reads
 * `CLAUDE_CODE_OAUTH_TOKEN` (a subscription token from `claude setup-token`)
 * from its environment. The runner fetches it from the server when it starts
 * the agent and passes it as `ctx.credential`; the driver sets it in the
 * adapter's environment only. A token in the runner's own environment is
 * dropped. When the session's owner has an Anthropic API key, the credential
 * is instead a model gateway token (`ANTHROPIC_AUTH_TOKEN`), and
 * `ANTHROPIC_BASE_URL` points at the server's gateway (`ctx.modelGateway`).
 * The runner advertises no file-system or terminal capability: Claude Code
 * reads, writes and runs commands itself inside the sandbox, and asks for
 * permission through `session/request_permission`, which maps one to one onto
 * the protocol's permission events.
 */
export class ClaudeCodeDriver implements AgentDriver {
  readonly id = 'claude-code' as const;
  /** Display metadata of this driver. */
  readonly definition = AGENT_DRIVER_DEFINITIONS[this.id];

  /**
   * Creates the driver.
   *
   * @param options - Connection override (tests) and environment.
   */
  constructor(private readonly options: ClaudeCodeDriverOptions = {}) {}

  /**
   * Starts the adapter, initializes ACP and opens an ACP session in the workdir.
   *
   * @param ctx - Session context.
   * @returns The session.
   * @throws Error when the adapter cannot start or the handshake fails (for
   *   example missing credentials: ACP error -32000).
   */
  async startSession(ctx: DriverSessionContext): Promise<AgentSession> {
    ctx.startupSignal?.throwIfAborted();
    // The token comes from the server at each start. The model gateway
    // supplies its own token and URL when it handles the Anthropic API.
    const configDir =
      this.options.configDir ??
      (ctx.conversation === undefined ? undefined : join(ctx.conversation.directory, 'claude'));
    const environment = agentEnvironment(this.options.env ?? globalThis.process.env, {
      ...ctx.env,
      ...CLAUDE_CONTAINER_ENV,
      ...(ctx.instructions === undefined ? {} : { HOME: ctx.instructions.home }),
      ...(configDir === undefined ? {} : { CLAUDE_CONFIG_DIR: configDir }),
      ...ctx.credential,
      ...claudeGatewayEnvironment(ctx.modelGateway),
    });
    const mcpTrust: Record<string, string> = {};
    for (const name of CHILD_TLS_ENV_NAMES) {
      const value = environment[name];
      if (value !== undefined) mcpTrust[name] = value;
    }
    const { target, process } = this.options.connect?.(ctx.workdir) ?? this.spawn(ctx, environment);
    const session = new ClaudeCodeSession(
      ctx,
      process,
      mcpTrust,
      this.options.configDir === undefined ? undefined : ctx.instructions?.markdown,
    );
    try {
      await session.open(target);
      ctx.startupSignal?.throwIfAborted();
    } catch (error) {
      await session.close();
      ctx.startupSignal?.throwIfAborted();
      throw error instanceof FatalDriverError ? error : agentFailure('claude-code', error, process);
    }
    return session;
  }

  private spawn(
    ctx: DriverSessionContext,
    environment: NodeJS.ProcessEnv,
  ): { target: AcpTarget; process: AgentProcess } {
    const process = new AgentProcess(
      CLAUDE_ACP_COMMAND,
      [],
      ctx.workdir,
      environment,
      ctx.agentStopGraceMs,
    );
    const { input, output } = process.streams();
    return { target: acp.ndJsonStream(input, output), process };
  }
}

/** One ACP session; at most one turn runs at a time (the runner queues prompts). */
class ClaudeCodeSession implements AgentSession {
  private connection: acp.ClientConnection | null = null;
  private acpSessionId: string | null = null;
  private turn: TurnState | null = null;
  private account: acp.AuthStatusResponse | null = null;
  private quota: acp.QuotaStatusResponse | null = null;
  private readonly recentTools = new Map<string, { turnId: string; command?: string }>();
  private configOptions: acp.SessionConfigOption[] = [];
  private defaultModel: string | null = null;
  /** Efforts, fast mode and Ultracode of each model, as the adapter told them. */
  private readonly knowledge = new ClaudeModelKnowledge();
  /** The request that opened the ACP session, reused to resume it with other settings. */
  private sessionRequest: acp.NewSessionRequest | null = null;
  /** Auto-compact window the ACP session was opened or last resumed with. */
  private openWindow: AutoCompactWindow | undefined;
  /** Whether the adapter can resume a session (needed to change the window). */
  private canResume = false;
  /** Options asked for by the last `configure`, to tell a refusal from a choice. */
  private requestedOptions: AgentOptions = {};
  /** Background tasks started and not ended yet (a window change would end them). */
  private readonly openTasks = new Set<string>();
  private configuring = false;
  /** Mode last reported by the agent (session/new, then current_mode_update). */
  private currentMode: string | null = null;
  /** Number of current_mode_update notifications received. */
  private modeReports = 0;
  /** Set once the session is open and Manual verified: from then on, any other mode is fatal. */
  private enforcing = false;
  /** Whether the session's mode catalog offers Claude Code's auto mode. */
  private offersAuto = false;
  /** Whether the approval mode asks for Claude Code's auto mode now (accepted as a mode). */
  private autoWanted = false;
  /** Models whose auto mode Claude Code refused (fell back or failed): not asked again. */
  private readonly autoRefused = new Set<string>();
  /** Whether the session was told that the fixed rule decides instead of auto mode. */
  private autoNoticeGiven = false;
  /** Set while the driver itself switches modes: a report then is recorded, then checked. */
  private switchingMode = false;
  /** Mode the session was in when it entered plan mode: leaving plan returns to it. */
  private beforePlan: string | null = null;
  /** The error that stopped this session for good, if any. */
  private fatal: FatalDriverError | null = null;
  /** Inline attachments stay in this ACP session's history, resent with each request. */
  private readonly inline: InlineBudget = {
    bytes: MAX_INLINE_SESSION_BYTES,
    visuals: MAX_INLINE_SESSION_VISUALS,
  };

  constructor(
    private readonly ctx: DriverSessionContext,
    private readonly process: AgentProcess | null,
    private readonly mcpTrust: Readonly<Record<string, string>>,
    // A mounted account's config directory holds its login and history. It
    // can be shared or read-only, so supply this session's file text via ACP.
    private readonly accountInstructions?: string,
  ) {}

  /**
   * Initializes ACP, opens the session and puts it in Manual mode.
   *
   * @remarks
   * Manual is enforced, not only requested: the mode catalog must offer it,
   * the switch must succeed, and the mode the agent reports afterwards must
   * be Manual. A later report of any other mode stops the session (see
   * {@link ClaudeCodeSession.onModeReported}).
   *
   * @param target - ACP stream or in-process agent.
   * @throws FatalDriverError when Manual is not offered, the switch fails or
   *   another mode is in effect after it.
   */
  async open(target: AcpTarget): Promise<void> {
    const app = acp
      .client({ name: 'orch-runner' })
      .onNotification(acp.methods.client.session.update, ({ params }) => {
        const update = params.update;
        if (params.sessionId !== this.acpSessionId) return;
        if (update.sessionUpdate === 'config_option_update') {
          this.updateConfigOptions(update.configOptions);
        }
        if (update.sessionUpdate === 'current_mode_update')
          this.onModeReported(update.currentModeId);
        if (update.sessionUpdate === 'tool_call_update') this.onToolRefused(update);
        this.onTimelineUpdate(update);
        this.turn?.onUpdate(update);
      })
      .onNotification(TASK_UPDATE_METHOD, TaskNotification, ({ params }) => {
        if (params.sessionId === this.acpSessionId) this.onTaskUpdate(params.update);
      })
      .onNotification(acp.methods.client.auth.statusUpdate, ({ params }) => {
        this.account = params;
        this.reportUsage();
      })
      .onNotification(acp.methods.client.quota.statusUpdate, ({ params }) => {
        this.quota = params;
        this.reportUsage();
      })
      .onRequest(acp.methods.client.session.requestPermission, ({ params }) =>
        this.onPermission(params),
      );
    const connection = app.connect(taskAwareStream(target));
    this.connection = connection;
    const signal = this.ctx.startupSignal;
    using _abort =
      signal === undefined
        ? undefined
        : addAbortListener(signal, () => {
            connection.close();
          });
    const initialized = await connection.agent.request(acp.methods.agent.initialize, {
      protocolVersion: acp.PROTOCOL_VERSION,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
        plan: {},
        _meta: {
          jetbrains: { air: { version: 1, capabilities: ['asyncTasks', 'backgroundSubagents'] } },
          terminal_output: true,
        },
      },
      clientInfo: { name: 'orch-runner', version: RUNNER_VERSION },
    });
    const instructions = [
      this.ctx.browserInstructions,
      this.ctx.resourceInstructions,
      this.accountInstructions,
    ]
      .filter(Boolean)
      .join('\n\n');
    const supportsInstructions = initialized.agentCapabilities?.sessionCapabilities?.systemPrompt;
    const servers = resolveMcpServers(
      this.ctx.mcp,
      initialized.agentCapabilities?.mcpCapabilities ?? {},
    );
    const mcpServers: acp.McpServer[] = servers.map((server) =>
      server.type === 'stdio'
        ? {
            // The pinned v1 adapter identifies stdio by the absence of a type field.
            name: server.name,
            command: server.command,
            args: server.args,
            env: Object.entries({ ...this.mcpTrust, ...server.env }).map(([name, value]) => ({
              name,
              value,
            })),
          }
        : {
            ...server,
            headers: Object.entries(server.headers).map(([name, value]) => ({ name, value })),
          },
    );
    // Never with a window on a model whose id names a fixed one; a model
    // known by its row only is refused it in `configure`.
    this.openWindow = hasFixedAutoCompactWindow('claude-code', { id: this.ctx.settings?.model })
      ? undefined
      : this.ctx.settings?.agentOptions?.autoCompactWindow;
    this.canResume = initialized.agentCapabilities?.sessionCapabilities?.resume != null;
    const request: acp.NewSessionRequest = {
      ...claudeSettingsMeta(this.openWindow),
      cwd: this.ctx.workdir,
      mcpServers,
      ...(instructions === '' || supportsInstructions == null
        ? {}
        : {
            systemPrompt: {
              mode: 'append' as const,
              content: [{ type: 'text' as const, text: instructions }],
            },
          }),
    };
    this.sessionRequest = request;
    const previousId = this.ctx.conversation?.id;
    if (previousId !== undefined && initialized.agentCapabilities?.loadSession !== true) {
      throw new Error('The Claude adapter cannot load the saved conversation');
    }
    const created: acp.NewSessionResponse =
      previousId === undefined
        ? await connection.agent.request<acp.NewSessionResponse>(
            acp.methods.agent.session.new,
            request,
          )
        : {
            ...(await connection.agent.request<acp.LoadSessionResponse>(
              acp.methods.agent.session.load,
              {
                ...request,
                sessionId: previousId,
              },
            )),
            sessionId: previousId,
          };
    this.acpSessionId = created.sessionId;
    this.updateConfigOptions(created.configOptions ?? []);
    const model = this.modelOption('model');
    this.defaultModel = defaultClaudeModel(model);
    const modes = created.modes;
    if (
      modes === undefined ||
      modes === null ||
      !modes.availableModes.some((mode) => mode.id === CLAUDE_PERMISSION_MODE)
    ) {
      throw new FatalDriverError(
        'Claude Code does not offer the Manual permission mode; refusing to run without it',
        'permission_mode_unavailable',
      );
    }
    this.offersAuto = modes.availableModes.some((mode) => mode.id === CLAUDE_AUTO_MODE);
    this.currentMode = modes.currentModeId;
    if (this.currentMode !== CLAUDE_PERMISSION_MODE) {
      const reportsBefore = this.modeReports;
      try {
        await connection.agent.request(acp.methods.agent.session.setMode, {
          sessionId: created.sessionId,
          modeId: CLAUDE_PERMISSION_MODE,
        });
      } catch (error) {
        throw new FatalDriverError(
          `Claude Code refused to switch to the Manual permission mode: ${errorText(error)}`,
          'permission_mode_unavailable',
        );
      }
      // Let notifications sent with the response be dispatched first: the
      // adapter may accept the request yet report another mode.
      await new Promise((resolve) => setImmediate(resolve));
      // No report: the successful response is the switch. A report wins.
      if (this.modeReports === reportsBefore) this.currentMode = CLAUDE_PERMISSION_MODE;
    }
    if (this.currentMode !== CLAUDE_PERMISSION_MODE) {
      throw new FatalDriverError(
        `Claude Code is in the "${this.currentMode}" permission mode after switching to Manual`,
        'permission_mode_unavailable',
      );
    }
    if (previousId === undefined) await this.ctx.conversation?.saveId(created.sessionId);
    this.enforcing = true;
    this.reportUsage();
    this.readUsage(connection, initialized.agentCapabilities);

    this.ctx.log.info('claude code session started', { sessionId: this.ctx.sessionId });
  }

  modelCatalog(): AgentModelCatalog {
    const model = this.modelOption('model');
    const models = claudeModelEntries(model, this.defaultModel, this.knowledge);
    const current = ModelIdSchema.safeParse(model?.currentValue);
    return { models, currentModelId: current.success ? current.data : null };
  }

  /**
   * Applies model, effort and agent options between turns.
   *
   * @remarks
   * Order as the adapter restores them (model decides which options exist,
   * the effort request carries Ultracode): window, model, Ultracode, fast
   * mode, effort. The auto-compact window is a Claude Code setting fixed for
   * the query, so changing it resumes the ACP session with the new setting
   * (the adapter rebuilds the query and keeps model, mode and options). Fast
   * mode and Ultracode are the adapter's `fast` and `ultracode` options,
   * offered only for models that take them: asking for one the current model
   * does not offer throws, and the previous selection is restored.
   *
   * @param settings - The selection to apply.
   * @throws Error with a message for the user when Claude Code refuses part of it.
   * @throws FatalDriverError when the previous selection cannot be restored.
   */
  async configure({ model, effort, agentOptions = {} }: AgentSettings): Promise<void> {
    this.throwIfFatal();
    const previousModel = this.modelOption('model')?.currentValue;
    const previousEffort = this.modelOption('thought_level')?.currentValue;
    const previousToggles = {
      fast: this.toggleOption('fast')?.currentValue,
      ultracode: this.toggleOption('ultracode')?.currentValue,
    };
    const targetModel = model ?? this.defaultModel;
    this.refuseFixedWindow(targetModel, agentOptions);
    const previousWindow = this.openWindow;
    // A model change in auto mode on a model without it makes the adapter
    // switch to Accept edits: change the model in Manual. The next turn asks
    // for auto again (applyApprovalMode).
    if (this.currentMode === CLAUDE_AUTO_MODE && !(await this.switchMode(CLAUDE_PERMISSION_MODE))) {
      throw new FatalDriverError(
        `Claude Code is in the "${this.currentMode}" permission mode after switching to Manual`,
        'permission_mode_unavailable',
      );
    }
    this.configuring = true;
    try {
      if (agentOptions.autoCompactWindow !== this.openWindow) {
        await this.resumeWithWindow(agentOptions.autoCompactWindow);
      }
      if (targetModel !== null) await this.selectSetting('model', targetModel);
      await this.selectToggle('ultracode', agentOptions.ultracode === true);
      await this.selectToggle('fast', agentOptions.fastMode === true);
      if (effort !== null || this.modelOption('thought_level') !== undefined) {
        await this.selectSetting('thought_level', effort ?? 'default');
      }
      this.requestedOptions = agentOptions;
    } catch (error) {
      // A fatal error (for example another permission mode after a resume)
      // stops the session: nothing to restore.
      if (error instanceof FatalDriverError) throw error;
      // The effort picker is model-specific. A refusal after a successful
      // model switch must restore the previous pair before processing input.
      try {
        // First the window: resuming rebuilds the query with its own choices.
        if (this.openWindow !== previousWindow) await this.resumeWithWindow(previousWindow);
        if (previousModel !== undefined) await this.selectSetting('model', previousModel);
        for (const id of ['ultracode', 'fast'] as const) {
          const value = previousToggles[id];
          if (value !== undefined && this.toggleOption(id) !== undefined) {
            await this.selectToggle(id, value === 'on');
          }
        }
        if (previousEffort !== undefined) await this.selectSetting('thought_level', previousEffort);
      } catch {
        throw new FatalDriverError(
          'Claude Code could not restore its previous model settings',
          'model_restore_failed',
        );
      }
      throw error;
    } finally {
      this.configuring = false;
    }
  }

  /**
   * Refuses an auto-compact window for a model whose window is Claude Code's
   * own (Haiku, Opus 4.5), before anything changes.
   *
   * @remarks
   * A catalog that says nothing of the model, or does not list it, cannot
   * refuse it: the session may even have opened with the window. The runtime
   * then applies the selection without it, which resumes the session on
   * Claude Code's own window.
   *
   * @param model - The model the selection asks for; null: none is known.
   * @param agentOptions - The options asked for.
   * @throws AgentOptionsRefusedError naming the option.
   */
  private refuseFixedWindow(model: string | null, agentOptions: AgentOptions): void {
    if (agentOptions.autoCompactWindow === undefined || model === null) return;
    const rows = selectRows(this.modelOption('model'));
    const row = rows.find(({ value }) => value === model);
    const label =
      row === undefined ? model : row.value === 'default' ? defaultRowName(row, rows) : row.name;
    if (!hasFixedAutoCompactWindow('claude-code', { id: model, label })) return;
    throw new AgentOptionsRefusedError(
      ['autoCompactWindow'],
      `Claude Code does not change the auto-compact window of ${label}`,
    );
  }

  /**
   * Resumes the open ACP session with another auto-compact window.
   *
   * @param window - The window to use; undefined: Claude Code's own.
   * @throws Error when the adapter cannot resume sessions or refuses.
   */
  private async resumeWithWindow(window: AutoCompactWindow | undefined): Promise<void> {
    const sessionId = this.acpSessionId;
    const request = this.sessionRequest;
    if (this.connection === null || sessionId === null || request === null) {
      throw new Error('Claude Code session is not open');
    }
    if (!this.canResume) {
      throw new Error(
        'This Claude Code version cannot change the auto-compact window of a running session',
      );
    }
    if (this.openTasks.size > 0) {
      // The resume restarts Claude Code, which ends its background tasks.
      throw new Error(
        'Stop the background tasks before changing the auto-compact window: the change restarts Claude Code',
      );
    }
    const connection = this.connection;
    const { _meta: _previous, ...base } = request;
    const next: acp.NewSessionRequest = { ...claudeSettingsMeta(window), ...base };
    const resume = (params: acp.NewSessionRequest) =>
      connection.agent.request<acp.ResumeSessionResponse>(acp.methods.agent.session.resume, {
        ...params,
        sessionId,
      });
    let resumed: acp.ResumeSessionResponse;
    try {
      resumed = await resume(next);
    } catch (error) {
      // The adapter may have closed the old query before failing: reopen the
      // session as it was, and stop for good when even that fails.
      try {
        this.applyResumed(await resume(request));
      } catch (restore) {
        if (restore instanceof FatalDriverError) throw restore;
        throw new FatalDriverError(
          `Claude Code could not restart after a failed auto-compact window change: ${errorText(restore)}`,
          'agent_option_restart_failed',
        );
      }
      throw new Error(`Claude Code did not change the auto-compact window: ${errorText(error)}`, {
        cause: error,
      });
    }
    this.sessionRequest = next;
    this.openWindow = window;
    this.applyResumed(resumed);
  }

  /**
   * Takes the options and mode a `session/resume` answered with.
   *
   * @param resumed - The adapter's answer.
   * @throws FatalDriverError when the resumed session is not in Manual mode.
   */
  private applyResumed(resumed: acp.ResumeSessionResponse): void {
    if (resumed.configOptions != null) this.updateConfigOptions(resumed.configOptions);
    if (resumed.modes != null) this.onModeReported(resumed.modes.currentModeId);
    this.throwIfFatal();
  }

  /**
   * The adapter's on/off option `fast` or `ultracode`, when the current model has it.
   *
   * @param id - The option's id.
   * @returns The option, or undefined when the adapter does not offer it now.
   */
  private toggleOption(id: ClaudeToggleId): AcpSelect | undefined {
    return this.configOptions.find(
      (option): option is AcpSelect => option.type === 'select' && option.id === id,
    );
  }

  /**
   * Turns the adapter's `fast` or `ultracode` option on or off.
   *
   * @param id - The option.
   * @param on - The state to reach.
   * @throws Error when the option is wanted on but the current model does not
   *   offer it, or when the adapter does not take the change.
   */
  private async selectToggle(id: ClaudeToggleId, on: boolean): Promise<void> {
    this.throwIfFatal();
    const option = this.toggleOption(id);
    const value = on ? 'on' : 'off';
    if (option === undefined) {
      if (!on) return;
      const current = this.modelOption('model');
      const row = selectRows(current).find(({ value }) => value === current?.currentValue);
      const model = row?.name ?? current?.currentValue ?? 'the current model';
      throw new AgentOptionsRefusedError(
        [CLAUDE_TOGGLE_OPTIONS[id]],
        `Claude Code does not offer ${CLAUDE_TOGGLE_LABELS[id]} for ${model}`,
      );
    }
    if (option.currentValue === value) return;
    if (!selectRows(option).some((row) => row.value === value)) {
      throw new Error(`Claude Code does not offer ${CLAUDE_TOGGLE_LABELS[id]} "${value}"`);
    }
    const sessionId = this.acpSessionId;
    if (this.connection === null || sessionId === null)
      throw new Error('Claude Code session is not open');
    const result = await this.connection.agent.request(acp.methods.agent.session.setConfigOption, {
      sessionId,
      configId: id,
      value,
    });
    this.updateConfigOptions(result.configOptions);
    this.throwIfFatal();
    if (this.toggleOption(id)?.currentValue !== value) {
      throw new Error(`Claude Code did not turn ${CLAUDE_TOGGLE_LABELS[id]} ${value}`);
    }
  }

  private modelOption(category: 'model' | 'thought_level'): AcpSelect | undefined {
    return this.configOptions.find(
      (option): option is AcpSelect => option.type === 'select' && option.category === category,
    );
  }

  private updateConfigOptions(options: acp.SessionConfigOption[]): void {
    const fastBefore = this.toggleOption('fast')?.currentValue;
    this.configOptions = options;
    this.knowledge.observe(options);
    if (!this.configuring) {
      this.reportFastModeRefusal(fastBefore);
      this.ctx.onModelsChanged?.();
    }
  }

  /**
   * Tells the user when Claude Code turned fast mode off on its own.
   *
   * @remarks
   * The adapter accepts the switch, then turns the option off when Claude
   * Code reports it cannot serve fast mode (plan, provider, rate limit...),
   * with the reason in the option's description. Without this notice the
   * session would show fast mode on while it runs at normal speed.
   *
   * @param before - The option's value before this update.
   */
  private reportFastModeRefusal(before: string | undefined): void {
    const fast = this.toggleOption('fast');
    if (this.requestedOptions.fastMode !== true || before !== 'on') return;
    // Gone with the model (the adapter keeps the intent), still pending or
    // cooling down: not a refusal. The adapter explains a refusal in the
    // option's description, and only then tells the user itself.
    if (fast === undefined || fast.currentValue !== 'off') return;
    const reason = fast.description?.split(' — ').slice(1).join(' — ').trim();
    if (reason === undefined || reason === '') return;
    this.ctx.emit?.({
      type: 'agent.error',
      payload: {
        turnId: this.turn?.turn.turnId ?? null,
        fatal: false,
        code: 'agent_option_refused',
        message: `Claude Code turned ${AGENT_OPTION_LABELS.fastMode.toLowerCase()} off: ${reason}`,
      },
    });
    // Off from now on: the runtime records it, and this driver no longer asks for it.
    const { fastMode: _refused, ...rest } = this.requestedOptions;
    this.requestedOptions = rest;
    this.ctx.onAgentOptionsRefused?.(['fastMode']);
  }

  private async selectSetting(category: 'model' | 'thought_level', value: string): Promise<void> {
    this.throwIfFatal();
    const option = this.modelOption(category);
    if (option?.currentValue === value) return;
    // ACP forwards unlisted model IDs to Claude Code for validation. Its initial
    // options can omit models listed by the native CLI or the Anthropic API.
    if (
      option === undefined ||
      (category === 'thought_level' && !selectRows(option).some((row) => row.value === value))
    ) {
      throw new Error(`Claude Code does not offer ${category} value "${value}"`);
    }
    const sessionId = this.acpSessionId;
    if (this.connection === null || sessionId === null)
      throw new Error('Claude Code session is not open');
    const result = await this.connection.agent.request(acp.methods.agent.session.setConfigOption, {
      sessionId,
      configId: option.id,
      value,
    });
    this.updateConfigOptions(result.configOptions);
    this.throwIfFatal();
    if (this.modelOption(category)?.currentValue !== value) {
      throw new Error(`Claude Code did not select ${category} value "${value}"`);
    }
  }

  private readUsage(
    connection: acp.ClientConnection,
    capabilities: acp.AgentCapabilities | undefined,
  ): void {
    if (this.ctx.emit === undefined) return;
    const deadline = { ...ACP_OPTIONAL_REQUEST, cancellationSignal: AbortSignal.timeout(6000) };
    if (capabilities?.auth?.status != null) {
      void connection.agent
        .request(acp.methods.agent.auth.status, {}, deadline)
        .then((account) => {
          this.account ??= account;
          this.reportUsage();
        })
        .catch(() => undefined);
    }
    if (capabilities?.quota != null) {
      void connection.agent
        .request(acp.methods.agent.quota.status, {}, deadline)
        .then((quota) => {
          this.quota ??= quota;
          this.reportUsage();
        })
        .catch(() => undefined);
    }
  }

  private reportUsage(): void {
    if (!this.enforcing || (this.quota === null && this.account === null)) return;
    const account = this.account?.accounts?.find((entry) => entry.active === true);
    const plan = z
      .object({ claudeCode: z.object({ plan: z.string().max(200) }) })
      .safeParse(account?._meta).data?.claudeCode.plan;
    const label = account?.email ?? account?.label;
    const meters: UsageMeter[] = [];
    for (const pool of this.quota?.pools ?? []) {
      for (const meter of pool.meters) {
        if (meters.length === MAX_USAGE_METERS) break;
        const resetsAt = meter.resetsAt == null ? NaN : Date.parse(meter.resetsAt);
        const parsed = UsageMeterSchema.safeParse({
          meterId: `${pool.poolId}/${meter.meterId}`,
          label: meter.label?.slice(0, 200) ?? null,
          model: pool.poolId.startsWith('seven_day_')
            ? (pool.label?.match(/^(.{1,200}) weekly$/)?.[1] ?? null)
            : null,
          windowSeconds: durationSeconds(meter.window),
          usedPercent:
            meter.usedPercent != null && meter.usedPercent >= 0 ? meter.usedPercent : null,
          resetsAt: Number.isFinite(resetsAt) ? new Date(resetsAt).toISOString() : null,
          status: UsageMeterStatusSchema.safeParse(meter.status).data ?? null,
        });
        if (parsed.success) meters.push(parsed.data);
      }
    }
    this.ctx.emit?.({
      type: 'usage.updated',
      payload: {
        driver: 'claude-code',
        accountLabel: label?.slice(0, 320) ?? null,
        planLabel: plan ?? null,
        meters,
      },
    });
  }

  private onTimelineUpdate(update: acp.SessionUpdate): void {
    const turnId = this.turn?.turn.turnId ?? null;
    if (
      update.sessionUpdate === 'plan' ||
      update.sessionUpdate === 'plan_update' ||
      update.sessionUpdate === 'plan_removed'
    ) {
      let planId = DEFAULT_PLAN_ID;
      let entries: unknown[] = [];
      if (update.sessionUpdate === 'plan') entries = update.entries;
      if (update.sessionUpdate === 'plan_removed') planId = update.planId;
      if (update.sessionUpdate === 'plan_update') {
        if (update.plan.type !== 'items') return;
        planId = update.plan.planId;
        entries = update.plan.entries;
      }
      if (!LocalIdSchema.safeParse(planId).success) return;
      const event = {
        type: 'plan.updated' as const,
        payload: {
          turnId,
          planId,
          entries: entries.slice(0, MAX_PLAN_ENTRIES).flatMap((entry) => {
            const parsed = PlanEntrySchema.safeParse(entry);
            return parsed.success ? [parsed.data] : [];
          }),
          explanation: null,
        },
      };
      if (this.turn !== null) this.turn.turn.emit(event);
      else this.ctx.emit?.(event);
      return;
    }
  }

  private onTaskUpdate(task: z.infer<typeof TaskUpdate>): void {
    const taskId = task.asyncTaskId;
    switch (task.sessionUpdate) {
      case 'async_task_spawned': {
        this.openTasks.add(taskId);
        const tool =
          task.toolCallId === undefined ? undefined : this.recentTools.get(task.toolCallId);
        this.ctx.emit?.({
          type: 'task.started',
          payload: {
            taskId,
            turnId: tool?.turnId ?? this.turn?.turn.turnId ?? null,
            toolCallId: task.toolCallId ?? null,
            kind: TaskKindSchema.safeParse(task.taskType).data ?? 'other',
            title: task.description ?? task.name,
            command: task.taskType === 'shell' ? (tool?.command ?? null) : null,
            canStop: task.canStop,
          },
        });
        break;
      }
      case 'async_task_progress':
        this.ctx.emit?.({
          type: 'task.updated',
          payload: { taskId, title: task.description, summary: firstLine(task.summary) },
        });
        break;
      case 'async_task_state_update':
        if (task.state === 'running') {
          if (task.summary !== undefined)
            this.ctx.emit?.({
              type: 'task.updated',
              payload: { taskId, summary: firstLine(task.summary) },
            });
          return;
        }
        this.openTasks.delete(taskId);
        this.ctx.emit?.({
          type: 'task.ended',
          payload: {
            taskId,
            status: task.state,
            summary: firstLine(task.summary) ?? null,
            exitCode: null,
            commandId: null,
          },
        });
        break;
    }
  }

  async stopTask(taskId: string): Promise<void> {
    const connection = this.connection;
    const sessionId = this.acpSessionId;
    if (connection === null || sessionId === null)
      throw new Error('Claude Code session is not open');
    const result = await connection.agent.request(
      '_session/async_task/stop',
      { sessionId, asyncTaskId: taskId },
      { ...ACP_OPTIONAL_REQUEST, cancellationSignal: AbortSignal.timeout(5000) },
    );
    if (!z.object({ stopped: z.literal(true) }).safeParse(result).success) {
      throw new Error('Claude Code could not stop the task');
    }
  }

  async runTurn(turn: TurnContext): Promise<TurnResult> {
    this.throwIfFatal();
    const interrupted = () => turn.signal.aborted;
    if (interrupted()) return { stopReason: 'cancelled', usage: null };
    const connection = this.connection;
    const sessionId = this.acpSessionId;
    if (connection === null || sessionId === null)
      throw new Error('Claude Code session is not open');
    const state = new TurnState(turn, (id, command) => {
      this.recentTools.set(id, { turnId: turn.turnId, command });
      if (this.recentTools.size > 1000) {
        const oldest = this.recentTools.keys().next().value;
        if (oldest !== undefined) this.recentTools.delete(oldest);
      }
    });
    this.turn = state;
    const onAbort = (): void => {
      void connection.agent
        .notify(acp.methods.agent.session.cancel, { sessionId })
        .catch(() => undefined);
    };
    turn.signal.addEventListener('abort', onAbort, { once: true });
    try {
      const prompt = await promptBlocks(turn, this.inline);
      turn.signal.throwIfAborted();
      const response = await connection.agent.request(acp.methods.agent.session.prompt, {
        sessionId,
        prompt,
      });
      this.throwIfFatal();
      const stopReason = mapStopReason(response.stopReason, turn.signal);
      await state.settle();
      state.finishOpenTools(stopReason === 'end_turn' ? 'completed' : 'failed');
      return {
        stopReason,
        usage: stopReason === 'cancelled' ? null : parseClaudeUsage(response.usage),
      };
    } catch (error) {
      await state.settle();
      state.finishOpenTools('failed');
      this.throwIfFatal();
      const failure = agentFailure('claude-code', error, this.process);
      if (interrupted()) throw failure;
      return reportAcpTurnError(turn, error, failure);
    } finally {
      turn.signal.removeEventListener('abort', onAbort);
      this.turn = null;
    }
  }

  /**
   * Puts Claude Code in its auto mode for a turn whose approval mode is
   * `auto`, and in Manual otherwise.
   *
   * @remarks
   * Auto is asked for only when the mode catalog offers it and Claude Code
   * has not refused it for the current model. The adapter answers a request
   * for auto on a model without it by switching to Accept edits (edits with
   * no check at all); any mode other than auto after the request is
   * therefore treated as a refusal: back to Manual, the fixed rule decides,
   * and the session is told once. In plan mode (read-only, entered with the
   * user's approval) the mode is left as it is, unless plan was entered from
   * auto and auto is no longer wanted: leaving plan would return to auto, so
   * the session goes to Manual at once.
   *
   * @param mode - The session's approval mode.
   * @returns Who decides, and the notice to show once when auto is not available.
   * @throws FatalDriverError when Claude Code cannot be put back in Manual.
   */
  async applyApprovalMode(mode: ApprovalMode): Promise<ApprovalDecider> {
    this.throwIfFatal();
    const model = this.modelOption('model')?.currentValue ?? '';
    const asked = mode === 'auto';
    this.autoWanted = asked && this.offersAuto && !this.autoRefused.has(model);
    if (this.currentMode !== 'plan' || (!this.autoWanted && this.beforePlan === CLAUDE_AUTO_MODE)) {
      const target = this.autoWanted ? CLAUDE_AUTO_MODE : CLAUDE_PERMISSION_MODE;
      if (this.currentMode !== target && !(await this.switchMode(target))) {
        if (!this.autoWanted) {
          throw new FatalDriverError(
            `Claude Code is in the "${this.currentMode ?? 'unknown'}" permission mode after switching to Manual`,
            'permission_mode_unavailable',
          );
        }
        this.autoWanted = false;
        this.autoRefused.add(model);
        this.autoNoticeGiven = false;
        if (!(await this.switchMode(CLAUDE_PERMISSION_MODE))) {
          throw new FatalDriverError(
            `Claude Code is in the "${this.currentMode ?? 'unknown'}" permission mode after its auto mode was refused`,
            'permission_mode_unavailable',
          );
        }
      }
    }
    if (this.autoWanted) return { decider: 'agent' };
    if (!asked || this.autoNoticeGiven) return { decider: 'rule' };
    this.autoNoticeGiven = true;
    return {
      decider: 'rule',
      notice: this.offersAuto
        ? "Claude Code's auto mode is not available for this model: in Auto, the fixed approval rule decides."
        : 'Claude Code does not offer its auto mode in this session: in Auto, the fixed approval rule decides.',
    };
  }

  /**
   * Asks Claude Code for a permission mode and checks the one it is in after.
   *
   * @param target - The mode wanted.
   * @returns Whether Claude Code is in that mode now.
   */
  private async switchMode(target: string): Promise<boolean> {
    const connection = this.connection;
    const sessionId = this.acpSessionId;
    if (connection === null || sessionId === null) return false;
    const reportsBefore = this.modeReports;
    this.switchingMode = true;
    try {
      await connection.agent.request(acp.methods.agent.session.setMode, {
        sessionId,
        modeId: target,
      });
      // Let notifications sent with the response be dispatched first: the
      // adapter may accept the request yet report another mode.
      await new Promise((resolve) => setImmediate(resolve));
      // No report: the successful response is the switch. A report wins.
      if (this.modeReports === reportsBefore) this.currentMode = target;
    } catch (error) {
      this.ctx.log.warn('claude code refused a permission mode', {
        mode: target,
        error: errorText(error),
      });
    } finally {
      this.switchingMode = false;
    }
    return this.currentMode === target;
  }

  /**
   * Throws the error that stopped this session, if any. A method rather than
   * an inline check: the field changes from notification handlers while a
   * turn is awaited.
   *
   * @throws FatalDriverError when the session was stopped.
   */
  private throwIfFatal(): void {
    if (this.fatal !== null) throw this.fatal;
  }

  /**
   * Records a mode reported by the agent. Once the session is open, any
   * mode other than Manual or plan (read-only, entered after the user
   * approved it) stops it: the running turn is cancelled, the
   * runtime is told through `onFatal`, and every later turn fails.
   *
   * @param modeId - Reported mode.
   */
  private onModeReported(modeId: string): void {
    const previous = this.currentMode;
    if (modeId === 'plan' && previous !== 'plan') this.beforePlan = previous;
    this.currentMode = modeId;
    this.modeReports += 1;
    if (
      this.enforcing &&
      !this.switchingMode &&
      this.fatal === null &&
      modeId === AUTO_MODE_FALLBACK &&
      (this.autoWanted || previous === CLAUDE_AUTO_MODE)
    ) {
      // The adapter left auto for Accept edits on its own, as after a switch
      // to a model without auto mode: never leave Accept edits active.
      this.leaveAutoFallback();
      return;
    }
    if (
      !this.enforcing ||
      this.switchingMode ||
      ACCEPTED_MODES.has(modeId) ||
      (modeId === CLAUDE_AUTO_MODE && this.autoWanted) ||
      this.fatal !== null
    )
      return;
    this.stop(
      new FatalDriverError(
        `Claude Code left the Manual permission mode (now "${modeId}"); the session was stopped`,
        'permission_mode_changed',
      ),
    );
  }

  /**
   * Records an action Claude Code's auto mode refused as dangerous, in a turn
   * where it decides: an `action.refused` event.
   *
   * @remarks
   * Only the adapter's structured denial counts (adapter 0.119.2,
   * `permissionDenied`): a `tool_call_update` with status `failed` and
   * `_meta.claudeCode.toolResponse.decisionReasonType` `classifier`. A
   * denial by a rule, a mode or a hook is not the classifier's judgement,
   * and no text of the update is parsed. The reason is the classifier's own
   * (`decisionReason`, else the SDK `message`).
   *
   * @param update - A tool call update from the agent.
   */
  private onToolRefused(update: acp.ToolCallUpdate): void {
    const turn = this.turn;
    if (turn === null || !this.autoWanted || update.status !== 'failed') return;
    const claudeCode: unknown = (update._meta as { claudeCode?: unknown } | null | undefined)
      ?.claudeCode;
    const response =
      typeof claudeCode === 'object' && claudeCode !== null && 'toolResponse' in claudeCode
        ? claudeCode.toolResponse
        : undefined;
    if (typeof response !== 'object' || response === null) return;
    const fields = response as Record<string, unknown>;
    if (fields.decisionReasonType !== 'classifier') return;
    const text =
      typeof fields.decisionReason === 'string'
        ? fields.decisionReason
        : typeof fields.message === 'string'
          ? fields.message
          : null;
    turn.turn.emit({
      type: 'action.refused',
      payload: {
        turnId: turn.turn.turnId,
        toolCallId: update.toolCallId,
        reason: text === null ? null : cutToLength(text, MAX_ACTION_REFUSAL_REASON_LENGTH),
      },
    });
  }

  /**
   * Returns to Manual after the adapter replaced auto with Accept edits on
   * its own: the model no longer offers auto mode, so the fixed rule decides,
   * the session is told, and auto is not asked again for this model.
   */
  private leaveAutoFallback(): void {
    const model = this.modelOption('model')?.currentValue ?? '';
    this.autoWanted = false;
    this.autoRefused.add(model);
    // Told here, once: the next turn's applyApprovalMode does not repeat it.
    this.autoNoticeGiven = true;
    void this.switchMode(CLAUDE_PERMISSION_MODE).then((manual) => {
      if (!manual) {
        this.stop(
          new FatalDriverError(
            `Claude Code stayed in the "${this.currentMode ?? 'unknown'}" permission mode after leaving its auto mode; the session was stopped`,
            'permission_mode_changed',
          ),
        );
        return;
      }
      this.ctx.emit?.({
        type: 'agent.error',
        payload: {
          turnId: null,
          message:
            "Claude Code's auto mode is not available for this model: in Auto, the fixed approval rule decides.",
          code: 'approval_mode_fallback',
          fatal: false,
        },
      });
    });
  }

  /**
   * Stops the session for good: the running turn is cancelled, the runtime
   * is told through `onFatal`, and every later turn fails.
   *
   * @param error - Why.
   */
  private stop(error: FatalDriverError): void {
    if (this.fatal !== null) return;
    this.fatal = error;
    const sessionId = this.acpSessionId;
    if (this.turn !== null && this.connection !== null && sessionId !== null) {
      void this.connection.agent
        .notify(acp.methods.agent.session.cancel, { sessionId })
        .catch(() => undefined);
    }
    this.ctx.onFatal?.(this.fatal);
  }

  async close(): Promise<void> {
    this.connection?.close();
    this.connection = null;
    await this.process?.stop();
  }

  private async onPermission(
    params: acp.RequestPermissionRequest,
  ): Promise<acp.RequestPermissionResponse> {
    const state = this.turn;
    if (state === null || state.turn.signal.aborted) return { outcome: { outcome: 'cancelled' } };
    const toolCallId = state.ensureToolCall(params.toolCall);
    let answer: PermissionDecision;
    try {
      answer = await state.turn.requestPermission({
        toolCallId,
        title: params.toolCall.title ?? 'The agent asks for permission',
        description: describeInput(params.toolCall.rawInput),
        options: params.options.map((option) => ({
          optionId: option.optionId,
          label: option.name,
          kind: option.kind,
        })),
      });
    } catch {
      return { outcome: { outcome: 'cancelled' } };
    }
    // Re-check against the options the agent offered: a contradictory answer
    // selects a reject option (or cancels), never an allow option.
    const choice = choosePermissionOption(params.options, answer.decision, answer.optionId);
    if (choice.optionId === null) return { outcome: { outcome: 'cancelled' } };
    return { outcome: { outcome: 'selected', optionId: choice.optionId } };
  }
}

/** Translates ACP updates of one turn into protocol events. */
/** ACP tool call or update carrying the agent's tool call ID. */
export type AcpTool = acp.ToolCallUpdate | (acp.ToolCall & { toolCallId: string });
type ToolDetails = Pick<
  EventPayload<'tool.updated'>,
  'title' | 'input' | 'command' | 'description' | 'paths'
>;

/** Maps ACP message and tool updates onto one product turn. */
export class TurnState {
  private pendingResults: Promise<void> = Promise.resolve();
  private messageIndex = 0;
  private currentMessage: string | null = null;
  private currentThought: string | null = null;
  private readonly openTools = new Map<
    string,
    {
      details: ToolDetails;
      output: ToolOutput;
      files: Map<string, ToolFileLines>;
      kind: ToolKind;
    }
  >();
  private readonly announcedTools = new Set<string>();

  constructor(
    readonly turn: TurnContext,
    private readonly onTool: (id: string, command: string | undefined) => void,
  ) {}

  onUpdate(update: acp.SessionUpdate): void {
    // ACP v1 writes one ordered sequence per text kind. A fallback-ID
    // change at a tool call is a timeline boundary, so no writer ID is passed.
    switch (update.sessionUpdate) {
      case 'agent_message_chunk': {
        const text = textOf(update.content);
        if (text === '') return;
        const messageId = update.messageId ?? (this.currentMessage ??= this.nextId('m'));
        this.turn.emit({
          type: 'assistant.delta',
          payload: { turnId: this.turn.turnId, messageId, text },
        });
        return;
      }
      case 'agent_thought_chunk': {
        const text = textOf(update.content);
        if (text === '') return;
        const messageId = update.messageId ?? (this.currentThought ??= this.nextId('r'));
        this.turn.emit({
          type: 'reasoning.delta',
          payload: { turnId: this.turn.turnId, messageId, text },
        });
        return;
      }
      case 'tool_call':
        this.ensureToolCall(update);
        this.maybeFinish(update);
        return;
      case 'tool_call_update':
        this.ensureToolCall(update);
        this.maybeFinish(update);
        return;
      default:
        return;
    }
  }

  /**
   * Emits `tool.call` the first time a tool call id is seen, and starts a new
   * assistant message afterwards (text after a tool is a new message).
   *
   * @param call - ACP tool call or tool call update.
   * @returns The tool call id.
   */
  ensureToolCall(call: AcpTool): string {
    const id = call.toolCallId;
    const meta = ToolMeta.safeParse(call._meta).data;
    const existing = this.openTools.get(id);
    if (this.announcedTools.has(id) && existing === undefined) return id;
    const kind = existing?.kind ?? mapKind(call.kind);
    const details = toolDetails(call, kind);
    const state = existing ?? {
      details: {},
      output: new ToolOutput(),
      files: new Map<string, ToolFileLines>(),
      kind,
    };
    if (meta?.terminal_output !== undefined) state.output.add(meta.terminal_output.data, true);
    if (meta?.terminal_output_delta !== undefined)
      state.output.add(meta.terminal_output_delta.data);
    for (const item of call.content ?? []) {
      if (
        item.type !== 'diff' ||
        !ToolPathSchema.safeParse({ path: item.path, line: null }).success
      )
        continue;
      if (!state.files.has(item.path) && state.files.size === MAX_TOOL_PATHS) continue;
      state.files.set(item.path, {
        path: item.path,
        ...replacementLines(item.oldText ?? null, item.newText),
      });
    }
    const previous = state.details;
    state.details = { ...previous, ...details };
    this.onTool(id, state.details.command);
    if (existing !== undefined) {
      if (!isDeepStrictEqual(previous, state.details)) {
        this.turn.emit({
          type: 'tool.updated',
          payload: { turnId: this.turn.turnId, toolCallId: id, ...details },
        });
      }
      return id;
    }
    this.announcedTools.add(id);
    this.openTools.set(id, state);
    this.currentMessage = null;
    this.currentThought = null;
    this.turn.emit({
      type: 'tool.call',
      payload: {
        turnId: this.turn.turnId,
        toolCallId: id,
        name: meta?.claudeCode?.toolName ?? call.kind ?? 'tool',
        title: call.title ?? 'Tool call',
        kind,
        input: call.rawInput ?? null,
        ...details,
      },
    });
    return id;
  }

  /**
   * Marks tools still open when the turn ends (no update arrived).
   *
   * @param status - Result status to record for them.
   */
  finishOpenTools(status: 'completed' | 'failed'): void {
    for (const id of [...this.openTools.keys()]) {
      this.emitResult(
        id,
        status,
        status === 'failed' ? 'The turn ended before the tool finished' : '',
      );
    }
  }

  private maybeFinish(update: acp.ToolCallUpdate): void {
    if (update.status !== 'completed' && update.status !== 'failed') return;
    const state = this.openTools.get(update.toolCallId);
    if (state === undefined) return;
    const output = outputOf(update);
    // The adapter sends an AIR client a completed Read without its text: AIR
    // reads the viewed file itself. This driver must stay an AIR client (the
    // adapter only reports async tasks and background subagents to one), so it
    // does the same, with the Read's own offset and limit, and says so: the
    // file may have changed since the agent read it.
    if (output === '' && update.status === 'completed' && state.kind === 'read') {
      const id = update.toolCallId;
      // Read without blocking the runner; the turn waits for it ({@link settle})
      // and the end of the turn no longer closes this tool.
      this.openTools.delete(id);
      // Chained: read back in parallel, emitted in the order the tools finished.
      const text = viewedFileText(state.details.input);
      this.pendingResults = this.pendingResults.then(async () => {
        const lines = await text;
        this.emitResult(id, 'completed', lines ? REBUILT_READ_NOTE + lines : '', state);
      });
      return;
    }
    this.emitResult(update.toolCallId, update.status, output);
  }

  /**
   * Waits for the results still being prepared (a Read read back from its
   * file), so they are emitted before the turn ends.
   */
  async settle(): Promise<void> {
    await this.pendingResults;
  }

  private emitResult(
    id: string,
    status: 'completed' | 'failed',
    output: string,
    state = this.openTools.get(id),
  ): void {
    this.openTools.delete(id);
    const result = state?.output.result(output) ?? { output };
    // AIR terminal_exit uses fallback values. A Bash failure may name its actual exit code.
    const rawExit =
      state?.kind === 'execute' && status === 'failed'
        ? /^Exit code (\d+)(?:\r?\n|$)/.exec(result.output)?.[1]
        : undefined;
    const exitCode = rawExit === undefined ? undefined : Number(rawExit);
    this.turn.emit({
      type: 'tool.result',
      payload: {
        turnId: this.turn.turnId,
        toolCallId: id,
        status,
        ...result,
        ...(Number.isSafeInteger(exitCode) ? { exitCode } : {}),
        ...(status === 'completed' && state?.files.size
          ? { files: [...state.files.values()] }
          : {}),
      },
    });
  }

  private nextId(prefix: string): string {
    this.messageIndex += 1;
    return `${this.turn.turnId}-${prefix}${this.messageIndex.toString()}`;
  }
}

type AcpSelect = Extract<acp.SessionConfigOption, { type: 'select' }>;

/** Ids of the adapter's on/off options for fast mode and Ultracode. */
type ClaudeToggleId = 'fast' | 'ultracode';

/** Names of the toggles in messages. */
const CLAUDE_TOGGLE_LABELS: Readonly<Record<ClaudeToggleId, string>> = {
  fast: 'fast mode',
  ultracode: 'Ultracode',
};

/** The agent option each toggle applies. */
const CLAUDE_TOGGLE_OPTIONS: Readonly<Record<ClaudeToggleId, AgentOptionName>> = {
  fast: 'fastMode',
  ultracode: 'ultracode',
};

/** Fast mode and Ultracode availability of one model. */
export interface ClaudeToggles {
  /** Whether the adapter offers its `fast` option for the model. */
  fastMode: boolean;
  /** Whether the adapter offers its `ultracode` option for the model. */
  ultracode: boolean;
}

/** The effort levels the adapter names on a row of its `model` option. */
const RowEfforts = z.object({
  jetbrains: z.object({
    air: z.object({ reasoningEfforts: z.object({ values: z.array(z.string()) }) }),
  }),
});

/**
 * What the adapter said about Claude Code's models: their effort levels, and
 * whether each takes fast mode and Ultracode.
 *
 * @remarks
 * Read from the session's config options (`session-config-options.js` of the
 * adapter), every time they change:
 *
 * - Effort levels of EVERY row: the adapter names them on each row of its
 *   `model` option (`_meta.jetbrains.air.reasoningEfforts.values`) for a
 *   client that declares the AIR extension, as this driver and the model
 *   probe do. The `thought_level` option gives those of the current model.
 * - Fast mode and Ultracode of the CURRENT model only: the adapter lists its
 *   `fast` and `ultracode` options when the current model takes them. So a
 *   model's toggles are known once it was selected, in a session or in the
 *   probe's own short session, which selects every row
 *   ({@link probeClaudeModels}).
 */
export class ClaudeModelKnowledge {
  private readonly efforts = new Map<string, AgentEffort[]>();
  private readonly toggles = new Map<string, ClaudeToggles>();

  /**
   * Takes a session's config options.
   *
   * @param options - The options, as `session/new`, `session/set_config_option`
   *   or a `config_option_update` gave them.
   */
  observe(options: readonly acp.SessionConfigOption[]): void {
    const select = (category: 'model' | 'thought_level') =>
      options.find(
        (option): option is AcpSelect => option.type === 'select' && option.category === category,
      );
    const model = select('model');
    for (const row of selectRows(model)) {
      const values = RowEfforts.safeParse(row._meta).data?.jetbrains.air.reasoningEfforts.values;
      if (values !== undefined) {
        this.efforts.set(
          row.value,
          AGENT_EFFORTS.filter((effort) => values.includes(effort)),
        );
      }
    }
    if (model === undefined) return;
    const levels = selectRows(select('thought_level'));
    this.efforts.set(
      model.currentValue,
      AGENT_EFFORTS.filter((effort) => levels.some(({ value }) => value === effort)),
    );
    const offers = (id: ClaudeToggleId) =>
      options.some((option) => option.type === 'select' && option.id === id);
    this.toggles.set(model.currentValue, {
      fastMode: offers('fast'),
      ultracode: offers('ultracode'),
    });
  }

  /**
   * The effort levels of a model.
   *
   * @param model - The row's value.
   * @returns Its levels, empty when it has none or the adapter did not say.
   */
  effortsOf(model: string): AgentEffort[] {
    return this.efforts.get(model) ?? [];
  }

  /**
   * Fast mode and Ultracode of a model.
   *
   * @param model - The row's value.
   * @returns Its toggles, or undefined while the model was never the current one.
   */
  togglesOf(model: string): ClaudeToggles | undefined {
    return this.toggles.get(model);
  }
}

/**
 * The `_meta` that gives Claude Code an auto-compact window.
 *
 * @param window - The window; undefined: Claude Code's own, no `_meta`.
 * @returns Fields to spread into `session/new`, `session/load` or `session/resume`.
 */
function claudeSettingsMeta(window: AutoCompactWindow | undefined): {
  _meta?: acp.NewSessionRequest['_meta'];
} {
  if (window === undefined) return {};
  return {
    _meta: {
      claudeCode: {
        options: {
          settings: {
            autoCompactEnabled: true,
            autoCompactWindow: AUTO_COMPACT_WINDOW_TOKENS[window],
          },
        },
      },
    },
  };
}

/**
 * What the driver knows of the agent options a Claude model takes.
 *
 * @remarks
 * The auto-compact window is the driver's own rule, known for every model
 * (`hasFixedAutoCompactWindow` of the protocol). Fast mode and Ultracode are
 * named only once
 * the adapter said (`true` or `false`); left out, the catalog keeps what it
 * knew of them, else the driver's table applies (`modelOptions` of the
 * protocol).
 *
 * @param id - The model row's value.
 * @param label - The model row's name.
 * @param toggles - Fast mode and Ultracode, once the model was the current one.
 * @returns What is known.
 */
function claudeModelOptions(
  id: string,
  label: string,
  toggles: ClaudeToggles | undefined,
): AgentModelOptions {
  return {
    ...(toggles === undefined ? {} : { fastMode: toggles.fastMode, ultracode: toggles.ultracode }),
    autoCompactWindows: hasFixedAutoCompactWindow('claude-code', { id, label })
      ? []
      : [...AUTO_COMPACT_WINDOWS],
  };
}

function selectRows(option: AcpSelect | undefined): acp.SessionConfigSelectOption[] {
  return (option?.options ?? []).flatMap((row) => ('options' in row ? row.options : [row]));
}

function defaultClaudeModel(model: AcpSelect | undefined): string | null {
  return selectRows(model).some(({ value }) => value === 'default')
    ? 'default'
    : (model?.currentValue ?? null);
}

const CLAUDE_MODEL_ID = /^claude-([a-z]+)-(\d{1,2})(?:-(\d{1,2}))?(?:-\d{8})?(?:\[\d+m\])?$/;

/**
 * The family and version a concrete Claude model id names.
 *
 * @remarks
 * Read from the id alone, never from a table: `claude-opus-5-5` gives
 * "Opus 5.5", `claude-sonnet-5` gives "Sonnet 5". A date suffix and a context
 * hint (`[1m]`) are ignored.
 *
 * @param id - A model id, as Claude Code reports it (`resolvedModel`).
 * @returns The name, or null for an id of another shape (an alias, a gateway id).
 */
export function claudeModelName(id: string): string | null {
  const match = CLAUDE_MODEL_ID.exec(id.trim().toLowerCase());
  const family = match?.[1];
  const major = match?.[2];
  if (family === undefined || major === undefined) return null;
  const version = match?.[3] === undefined ? major : `${major}.${match[3]}`;
  return `${family.charAt(0).toUpperCase()}${family.slice(1)} ${version}`;
}

/**
 * The name of the `default` row: "Default (Opus 5.5)".
 *
 * @remarks
 * The adapter describes the row with the model it runs: the bare name of a
 * listed row ("Opus", for the row it named "Opus 5.5") or a concrete model
 * id. Any other description (free text) leaves Claude Code's own name.
 *
 * @param row - The `default` row.
 * @param rows - Every row of the model option.
 * @returns The name to show.
 */
function defaultRowName(
  row: acp.SessionConfigSelectOption,
  rows: readonly acp.SessionConfigSelectOption[],
): string {
  const target = row.description?.trim() ?? '';
  if (target === '') return row.name;
  const named = rows.filter(
    ({ value, name }) =>
      value !== 'default' &&
      (name === target ||
        (name.startsWith(`${target} `) && /^\d+(\.\d+)?$/.test(name.slice(target.length + 1)))),
  );
  const runs = named.length === 1 ? named[0]?.name : claudeModelName(target);
  return runs == null ? row.name : `${DEFAULT_SETTING_LABEL} (${runs})`;
}

/**
 * A model Claude Code knows outside its picker, as "More models" lists it.
 *
 * @remarks
 * A session passes its id to Claude Code as is, and the adapter has no model
 * information for an id outside its own rows (`applyConfigOptionValue` in
 * `v1/acp-agent.js`: `modelInfos.find(...)` gives nothing), so it offers such
 * a model neither fast mode nor Ultracode nor an effort level. Known, not
 * guessed: the entry says `false` for both, and only the auto-compact window
 * remains.
 *
 * @param id - The concrete model id, which a session passes to Claude Code as is.
 * @param label - Claude Code's own name for it.
 * @returns The entry, or null when the id or the name is not valid.
 */
export function secondaryClaudeModel(id: string, label: string): AgentModel | null {
  const row = AgentModelSchema.safeParse({
    id,
    label,
    featured: false,
    supportedOptions: claudeModelOptions(id, label, { fastMode: false, ultracode: false }),
  });
  return row.success ? row.data : null;
}

function claudeModelEntries(
  model: AcpSelect | undefined,
  defaultModel: string | null,
  knowledge: ClaudeModelKnowledge,
): AgentModel[] {
  const rows = selectRows(model);
  return rows
    .flatMap((option) => {
      const { value, name } = option;
      const row = AgentModelSchema.safeParse({
        id: value,
        label: value === 'default' ? defaultRowName(option, rows) : name,
        isDefault: value === defaultModel,
        supportedEfforts: knowledge.effortsOf(value),
        supportedOptions: claudeModelOptions(value, name, knowledge.togglesOf(value)),
      });
      return row.success ? [row.data] : [];
    })
    .slice(0, MAX_AGENT_MODELS);
}

/**
 * The capabilities a client declares to get each row's effort levels
 * ({@link ClaudeModelKnowledge}): the adapter's AIR extension, without any of
 * its optional capabilities.
 */
export const CLAUDE_ROW_EFFORTS_CAPABILITY = {
  jetbrains: { air: { version: 1, capabilities: [] as string[] } },
} as const;

/** How a probe selects a model in its own session. */
export type ClaudeModelSelector = (
  configId: string,
  value: string,
) => Promise<readonly acp.SessionConfigOption[]>;

/**
 * Reads the catalog from a new, empty ACP session: every row with its effort
 * levels, and fast mode and Ultracode for each row the probe could select.
 *
 * @remarks
 * The adapter shows fast mode and Ultracode for the current model only, so
 * the probe selects each row in turn (`session/set_config_option`: a control
 * request to Claude Code, no prompt and no turn) and reads what the adapter
 * then offers, exactly as a running session learns it. The row the session
 * started on is selected again at the end. A row that cannot be selected, or
 * that the deadline leaves out, says nothing of its fast mode and Ultracode:
 * the catalog then keeps what it knew of them, else offers the driver's table.
 *
 * @param options - The config options `session/new` answered with.
 * @param select - Selects a row and returns the options that follow.
 * @param signal - Stops the selection; the rows read so far are returned.
 *   Already aborted: no row is selected (a sign-in, which never waits for it).
 * @returns The models, the default first as the adapter lists them.
 */
export async function probeClaudeModels(
  options: readonly acp.SessionConfigOption[],
  select: ClaudeModelSelector,
  signal: AbortSignal,
): Promise<AgentModel[]> {
  const knowledge = new ClaudeModelKnowledge();
  knowledge.observe(options);
  const modelOf = (list: readonly acp.SessionConfigOption[]) =>
    list.find(
      (option): option is AcpSelect => option.type === 'select' && option.category === 'model',
    );
  const model = modelOf(options);
  if (model === undefined) return [];
  const started = model.currentValue;
  let current = started;
  const choose = async (value: string): Promise<void> => {
    if (value === current) return;
    const next = await select(model.id, value);
    // Another row than the one asked for teaches nothing about that row.
    const selected = modelOf(next)?.currentValue;
    if (selected === undefined) return;
    current = selected;
    knowledge.observe(next);
  };
  for (const { value } of selectRows(model).slice(0, MAX_AGENT_MODELS)) {
    if (signal.aborted) break;
    // A refusal (a model the account cannot use) leaves the row unknown.
    await choose(value).catch(() => undefined);
  }
  if (!signal.aborted) await choose(started).catch(() => undefined);
  return claudeModelEntries(model, defaultClaudeModel(model), knowledge);
}

function textOf(block: acp.ContentBlock): string {
  return block.type === 'text' ? block.text : '';
}

/**
 * The text a tool result block shows: its text, an embedded resource's text
 * (or its URI when it holds bytes), a link's name and URI, or a placeholder
 * for an image or audio clip, whose bytes never enter the log.
 *
 * @param block - A content block of a tool result.
 * @returns The text, empty for nothing to show.
 */
function resultText(block: acp.ContentBlock): string {
  switch (block.type) {
    case 'text':
      return block.text;
    case 'resource':
      return 'text' in block.resource ? block.resource.text : `[${block.resource.uri}]`;
    case 'resource_link':
      return `${block.name} (${block.uri})`;
    case 'image':
    case 'audio':
      return `[${block.mimeType} ${block.type}]`;
    default:
      return '';
  }
}

/**
 * Heads a Read result the runner read back from the file ({@link viewedFileText})
 * rather than received from the agent. First, so the output's size cap never cuts it.
 */
const REBUILT_READ_NOTE = '[read from the file by the runner after the tool finished]\n';

/** Most bytes of a viewed file read back for a Read result (the log keeps far less). */
const MAX_VIEWED_FILE_BYTES = 1024 * 1024;

/** Lines a Read returns when its input names no limit (Claude Code's default). */
const DEFAULT_READ_LINES = 2000;

const ReadInput = z.object({
  file_path: z.string(),
  offset: z.number().int().positive().optional(),
  limit: z.number().int().positive().optional(),
});

/**
 * The lines a Read returned, read again from the file it names: what an AIR
 * client shows for a Read whose result carries no text.
 *
 * @remarks
 * Plain lines, without the model's line numbers, so the timeline can colour
 * them like the file. Read when the tool completes, right after the agent read
 * it. Null for a relative path, a file that cannot be read, or binary content
 * (a NUL byte: images, PDFs and notebooks come back as other blocks), and
 * for anything but a regular file (opened without blocking, then checked).
 *
 * @param input - The Read's raw input (`file_path`, `offset`, `limit`).
 * @returns The lines, or null.
 */
async function viewedFileText(input: unknown): Promise<string | null> {
  const read = ReadInput.safeParse(input);
  if (!read.success || !isAbsolute(read.data.file_path)) return null;
  let text: string;
  try {
    // Non-blocking: a path that became a FIFO or a device never holds the
    // event loop; only a regular file is read.
    const file = await open(read.data.file_path, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      if (!(await file.stat()).isFile()) return null;
      const buffer = Buffer.alloc(MAX_VIEWED_FILE_BYTES);
      let length = 0;
      while (length < buffer.length) {
        const { bytesRead } = await file.read(buffer, length, buffer.length - length, length);
        if (bytesRead === 0) break;
        length += bytesRead;
      }
      if (buffer.subarray(0, length).includes(0)) return null;
      text = buffer.toString('utf8', 0, length);
    } finally {
      await file.close();
    }
  } catch {
    return null;
  }
  const start = (read.data.offset ?? 1) - 1;
  const lines = text.replace(/\n$/, '').split('\n');
  return lines.slice(start, start + (read.data.limit ?? DEFAULT_READ_LINES)).join('\n');
}

// The SDK's session router validates the standard union before calling app handlers.
// Route the adapter's three validated extensions to an ordinary custom notification.
function taskAwareStream(target: AcpTarget): acp.Stream {
  const agentUpdates = new TransformStream<acp.AnyMessage, acp.AnyMessage>({
    transform(message, controller) {
      if (
        'method' in message &&
        !('id' in message) &&
        message.method === acp.methods.client.session.update
      ) {
        const task = TaskNotification.safeParse(message.params);
        if (task.success) {
          controller.enqueue({ ...message, method: TASK_UPDATE_METHOD, params: task.data });
          return;
        }
      }
      controller.enqueue(message);
    },
  });
  if ('writable' in target) {
    return { writable: target.writable, readable: target.readable.pipeThrough(agentUpdates) };
  }
  const clientMessages = new TransformStream<acp.AnyMessage, acp.AnyMessage>();
  target.connect({ readable: clientMessages.readable, writable: agentUpdates.writable });
  return { writable: clientMessages.writable, readable: agentUpdates.readable };
}

function toolDetails(call: AcpTool, kind: ToolKind): ToolDetails {
  const shell = kind === 'execute' ? ShellInput.safeParse(call.rawInput).data : undefined;
  const diffLocations = call.content?.flatMap((item) =>
    item.type === 'diff' ? [{ path: item.path, line: null }] : [],
  );
  const locations = call.locations ?? (diffLocations?.length ? diffLocations : undefined);
  const paths = locations?.slice(0, MAX_TOOL_PATHS).flatMap(({ path, line }) => {
    const parsed = ToolPathSchema.safeParse({ path, line: line ?? null });
    return parsed.success ? [parsed.data] : [];
  });
  return {
    ...(call.title == null ? {} : { title: call.title }),
    ...(call.rawInput == null ? {} : { input: call.rawInput }),
    ...(shell?.command === undefined ? {} : { command: shell.command }),
    ...(shell?.description === undefined ? {} : { description: shell.description }),
    ...(paths === undefined ? {} : { paths }),
  };
}

function firstLine(summary: string | undefined): string | undefined {
  return summary === undefined ? undefined : secrets.redact(summary).split(/\r?\n/, 1)[0];
}

function durationSeconds(window: string | null | undefined): number | null {
  const match = /^P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(
    window ?? '',
  );
  if (match === null) return null;
  const seconds = [604800, 86400, 3600, 60, 1].reduce(
    (total, unit, index) => total + Number(match[index + 1] ?? 0) * unit,
    0,
  );
  return seconds > 0 && Number.isSafeInteger(seconds) ? seconds : null;
}

function mapKind(kind: acp.ToolKind | null | undefined): ToolKind {
  if (kind === undefined || kind === null || kind === 'switch_mode') return 'other';
  return kind;
}

/**
 * The fence the adapter puts around the text of a failed tool result
 * (`markdownEscape` in its `tool-calls/content.js`): three backticks or more,
 * more than any fence inside the text, on a line of their own at both ends.
 */
const ERROR_FENCE = /^(`{3,})\n([\s\S]*)\n\1$/;

/**
 * The text of a failed tool result as the tool wrote it, without the fence
 * the adapter wraps it in for Markdown clients: the timeline shows it as
 * plain output, where the fence would be read as part of the error.
 *
 * @param text - The text of one content block of a failed result.
 * @returns The text inside the adapter's fence, or the text as it is.
 */
export function withoutErrorFence(text: string): string {
  return ERROR_FENCE.exec(text)?.[2] ?? text;
}

function outputOf(update: acp.ToolCallUpdate): string {
  const failed = update.status === 'failed';
  const parts: string[] = [];
  for (const item of update.content ?? []) {
    if (item.type === 'content') {
      const text = resultText(item.content);
      parts.push(failed && item.content.type === 'text' ? withoutErrorFence(text) : text);
    }
    if (item.type === 'diff') parts.push(`--- ${item.path}\n${item.newText}`);
    else if (item.type === 'terminal') parts.push(`[terminal ${item.terminalId}]`);
  }
  const text = parts.filter((part) => part !== '').join('\n');
  if (text !== '') return text;
  if (update.rawOutput === undefined || update.rawOutput === null) return '';
  return typeof update.rawOutput === 'string'
    ? update.rawOutput
    : JSON.stringify(update.rawOutput, null, 2);
}

/**
 * Describes a tool's raw input for a permission card: the input as text,
 * with known secrets redacted, shortened to 2,000 characters.
 *
 * @param input - Raw input from the agent.
 * @returns The description, or null without input.
 */
export function describeInput(input: unknown): string | null {
  if (input === undefined || input === null) return null;
  const raw = typeof input === 'string' ? input : JSON.stringify(input, null, 2);
  // Redacted before it is shortened: a cut secret would not be recognised.
  const text = secrets.redact(raw);
  return text.length > 2000 ? `${sliceText(text, 2000)}…` : text;
}

/**
 * Maps ACP stop reasons, with cancellation taking precedence.
 * @param reason - Stop reason reported by the agent.
 * @param signal - Runner turn cancellation signal.
 * @returns The product stop reason.
 */
export function mapStopReason(reason: acp.StopReason, signal: AbortSignal): StopReason {
  if (signal.aborted) return 'cancelled';
  switch (reason) {
    case 'end_turn':
    case 'cancelled':
    case 'refusal':
    case 'max_tokens':
      return reason;
    case 'max_turn_requests':
      return 'max_tokens';
  }
}

const TokenCount = z.int().nonnegative();
const ClaudePromptUsage = z.object({
  inputTokens: TokenCount,
  outputTokens: TokenCount,
  cachedReadTokens: TokenCount.nullish(),
  cachedWriteTokens: TokenCount.nullish(),
});

/**
 * Reads the explicit per-prompt counters. Adapter 0.119.2 computes
 * `totalTokens` by summing uncached input, output, cache reads and cache
 * creation. The individual counters are authoritative for this projection.
 * Cache reads and creation count as input because Claude bills both as
 * input. Cancelled turns skip this tally.
 * @param usage - Usage from the ACP prompt response.
 * @returns The token counts, or null when the tally is missing or invalid.
 */
function parseClaudeUsage(usage: unknown): TurnResult['usage'] {
  const tally = ClaudePromptUsage.safeParse(usage).data;
  if (tally === undefined) return null;
  const { outputTokens } = tally;
  const inputTokens =
    tally.inputTokens + (tally.cachedReadTokens ?? 0) + (tally.cachedWriteTokens ?? 0);
  return Number.isSafeInteger(inputTokens) ? { inputTokens, outputTokens } : null;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : JSON.stringify(error);
}

/**
 * Records an ACP prompt failure and keeps the conversation open for recovery.
 * @param turn - The active turn.
 * @param error - Original RPC error.
 * @param failure - Driver error with diagnostic context.
 * @returns The failed or cancelled turn result.
 */
export function reportAcpTurnError(turn: TurnContext, error: unknown, failure: Error): TurnResult {
  const message = error instanceof Error ? error.message : failure.message;
  const expired =
    /\b(?:OAuth token revoked|login expired|session expired|login reached its time limit|401 Unauthorized|HTTP 401|UNAUTHENTICATED)\b/i.test(
      message,
    );
  const missing =
    (error instanceof acp.RequestError && error.code === acp.RequestError.authRequired().code) ||
    /\b(?:Please run \/login|Run claude auth login to authenticate)\b/i.test(message);
  turn.emit({
    type: 'agent.error',
    payload: {
      turnId: turn.turnId,
      message: failure.message,
      code: expired ? AGENT_AUTH_EXPIRED : missing ? AGENT_AUTH_MISSING : null,
      fatal: false,
    },
  });
  return { stopReason: 'error', usage: null };
}
