import { addAbortListener } from 'node:events';
import * as acp from '@agentclientprotocol/sdk';
import {
  AGENT_EFFORTS,
  AgentModelSchema,
  choosePermissionOption,
  MAX_AGENT_MODELS,
  ModelIdSchema,
  type AgentEffort,
  type EventPayload,
} from '@app/protocol';
import { AgentProcess, agentEnvironment, agentFailure } from './agent-process.js';
import {
  type AgentDriver,
  type AgentSession,
  type AgentModelCatalog,
  type AgentSettings,
  type DriverSessionContext,
  type PermissionDecision,
  type StopReason,
  type TurnContext,
  type TurnResult,
  FatalDriverError,
} from './agent-driver.js';
import { RUNNER_VERSION } from '../version.js';
import { secrets } from '../secrets.js';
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
 * approves actions without asking. An orchestrator exists so the user
 * approves work, so the driver selects `default` ("Manual": every tool that
 * changes something asks for permission).
 */
export const CLAUDE_PERMISSION_MODE = 'default';

/**
 * Modes a running session may be in: Manual, and plan (read-only, stricter
 * than Manual; Claude Code enters it after the user approves EnterPlanMode
 * and leaves it through an ExitPlanMode request). Any other mode would let
 * actions run without approval.
 */
const ACCEPTED_MODES: ReadonlySet<string> = new Set([CLAUDE_PERMISSION_MODE, 'plan']);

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
}

type ToolKind = EventPayload<'tool.call'>['kind'];

/**
 * {@link AgentDriver} for Claude Code, driven over the Agent Client Protocol
 * through the `claude-agent-acp` adapter.
 *
 * @remarks
 * Authentication: the adapter's bundled Claude Code reads
 * `CLAUDE_CODE_OAUTH_TOKEN` (a subscription token from `claude setup-token`)
 * from the environment, which the server passes to the sandbox at creation.
 * The runner advertises no file-system or terminal capability: Claude Code
 * reads, writes and runs commands itself inside the sandbox, and asks for
 * permission through `session/request_permission`, which maps one to one onto
 * the protocol's permission events.
 */
export class ClaudeCodeDriver implements AgentDriver {
  readonly id = 'claude-code' as const;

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
    const { target, process } = this.options.connect?.(ctx.workdir) ?? this.spawn(ctx);
    const session = new ClaudeCodeSession(ctx, process);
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

  private spawn(ctx: DriverSessionContext): { target: AcpTarget; process: AgentProcess } {
    const process = new AgentProcess(
      CLAUDE_ACP_COMMAND,
      [],
      ctx.workdir,
      agentEnvironment(this.options.env ?? globalThis.process.env, { ...CLAUDE_CONTAINER_ENV }, [
        'CLAUDE_CODE_OAUTH_TOKEN',
      ]),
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
  private configOptions: acp.SessionConfigOption[] = [];
  private defaultModel: string | null = null;
  private readonly modelEfforts = new Map<string, AgentEffort[]>();
  private configuring = false;
  /** Mode last reported by the agent (session/new, then current_mode_update). */
  private currentMode: string | null = null;
  /** Number of current_mode_update notifications received. */
  private modeReports = 0;
  /** Set once the session is open and Manual verified: from then on, any other mode is fatal. */
  private enforcing = false;
  /** The error that stopped this session for good, if any. */
  private fatal: FatalDriverError | null = null;

  constructor(
    private readonly ctx: DriverSessionContext,
    private readonly process: AgentProcess | null,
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
        this.turn?.onUpdate(update);
      })
      .onRequest(acp.methods.client.session.requestPermission, ({ params }) =>
        this.onPermission(params),
      );
    const connection = 'writable' in target ? app.connect(target) : app.connect(target);
    this.connection = connection;
    const signal = this.ctx.startupSignal;
    using _abort =
      signal === undefined
        ? undefined
        : addAbortListener(signal, () => {
            connection.close();
          });
    await connection.agent.request(acp.methods.agent.initialize, {
      protocolVersion: acp.PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'orch-runner', version: RUNNER_VERSION },
    });
    const created = await connection.agent.request(acp.methods.agent.session.new, {
      cwd: this.ctx.workdir,
      mcpServers: [],
    });
    this.acpSessionId = created.sessionId;
    this.updateConfigOptions(created.configOptions ?? []);
    const model = this.modelOption('model');
    this.defaultModel = selectRows(model).some(({ value }) => value === 'default')
      ? 'default'
      : (model?.currentValue ?? null);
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
    this.enforcing = true;
    this.ctx.log.info('claude code session started', { sessionId: this.ctx.sessionId });
  }

  modelCatalog(): AgentModelCatalog {
    const model = this.modelOption('model');
    const models = selectRows(model)
      .flatMap(({ value, name }) => {
        const row = AgentModelSchema.safeParse({
          id: value,
          label: name,
          isDefault: value === this.defaultModel,
          supportedEfforts: this.modelEfforts.get(value) ?? [],
        });
        return row.success ? [row.data] : [];
      })
      .slice(0, MAX_AGENT_MODELS);
    const current = ModelIdSchema.safeParse(model?.currentValue);
    return { models, currentModelId: current.success ? current.data : null };
  }

  async configure({ model, effort }: AgentSettings): Promise<void> {
    this.throwIfFatal();
    const previousModel = this.modelOption('model')?.currentValue;
    const previousEffort = this.modelOption('thought_level')?.currentValue;
    const targetModel = model ?? this.defaultModel;
    this.configuring = true;
    try {
      if (targetModel !== null) await this.selectSetting('model', targetModel);
      if (effort !== null || this.modelOption('thought_level') !== undefined) {
        await this.selectSetting('thought_level', effort ?? 'default');
      }
    } catch (error) {
      // The effort picker is model-specific. A refusal after a successful
      // model switch must restore the previous pair before processing input.
      try {
        if (previousModel !== undefined) await this.selectSetting('model', previousModel);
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

  private modelOption(category: 'model' | 'thought_level'): AcpSelect | undefined {
    return this.configOptions.find(
      (option): option is AcpSelect => option.type === 'select' && option.category === category,
    );
  }

  private updateConfigOptions(options: acp.SessionConfigOption[]): void {
    this.configOptions = options;
    const model = this.modelOption('model')?.currentValue;
    if (model !== undefined) {
      const options = selectRows(this.modelOption('thought_level'));
      this.modelEfforts.set(
        model,
        AGENT_EFFORTS.filter((effort) => options.some(({ value }) => value === effort)),
      );
    }
    if (!this.configuring) this.ctx.onModelsChanged?.();
  }

  private async selectSetting(category: 'model' | 'thought_level', value: string): Promise<void> {
    this.throwIfFatal();
    const option = this.modelOption(category);
    if (option?.currentValue === value) return;
    if (option === undefined || !selectRows(option).some((row) => row.value === value)) {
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

  async runTurn(turn: TurnContext): Promise<TurnResult> {
    this.throwIfFatal();
    if (turn.signal.aborted) return { stopReason: 'cancelled', usage: null };
    const connection = this.connection;
    const sessionId = this.acpSessionId;
    if (connection === null || sessionId === null)
      throw new Error('Claude Code session is not open');
    const state = new TurnState(turn);
    this.turn = state;
    const onAbort = (): void => {
      void connection.agent
        .notify(acp.methods.agent.session.cancel, { sessionId })
        .catch(() => undefined);
    };
    turn.signal.addEventListener('abort', onAbort, { once: true });
    try {
      const response = await connection.agent.request(acp.methods.agent.session.prompt, {
        sessionId,
        prompt: [{ type: 'text', text: turn.text }],
      });
      this.throwIfFatal();
      const stopReason = mapStopReason(response.stopReason, turn.signal);
      state.finishOpenTools(stopReason === 'end_turn' ? 'completed' : 'failed');
      return { stopReason, usage: null };
    } catch (error) {
      state.finishOpenTools('failed');
      this.throwIfFatal();
      throw agentFailure('claude-code', error, this.process);
    } finally {
      turn.signal.removeEventListener('abort', onAbort);
      this.turn = null;
    }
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
    this.currentMode = modeId;
    this.modeReports += 1;
    if (!this.enforcing || ACCEPTED_MODES.has(modeId) || this.fatal !== null) return;
    this.fatal = new FatalDriverError(
      `Claude Code left the Manual permission mode (now "${modeId}"); the session was stopped`,
      'permission_mode_changed',
    );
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
class TurnState {
  private messageIndex = 0;
  private currentMessage: string | null = null;
  private currentThought: string | null = null;
  private readonly openTools = new Map<string, string>();
  private readonly announcedTools = new Set<string>();

  constructor(readonly turn: TurnContext) {}

  onUpdate(update: acp.SessionUpdate): void {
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
  ensureToolCall(call: acp.ToolCallUpdate | (acp.ToolCall & { toolCallId: string })): string {
    const id = call.toolCallId;
    if (this.announcedTools.has(id)) return id;
    this.announcedTools.add(id);
    this.openTools.set(id, call.title ?? 'Tool call');
    this.currentMessage = null;
    this.currentThought = null;
    this.turn.emit({
      type: 'tool.call',
      payload: {
        turnId: this.turn.turnId,
        toolCallId: id,
        name: toolName(call),
        title: call.title ?? 'Tool call',
        kind: mapKind(call.kind),
        input: call.rawInput ?? null,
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
    if (!this.openTools.has(update.toolCallId)) return;
    this.emitResult(update.toolCallId, update.status, outputOf(update));
  }

  private emitResult(id: string, status: 'completed' | 'failed', output: string): void {
    this.openTools.delete(id);
    this.turn.emit({
      type: 'tool.result',
      payload: { turnId: this.turn.turnId, toolCallId: id, status, output },
    });
  }

  private nextId(prefix: string): string {
    this.messageIndex += 1;
    return `${this.turn.turnId}-${prefix}${this.messageIndex.toString()}`;
  }
}

type AcpSelect = Extract<acp.SessionConfigOption, { type: 'select' }>;

function selectRows(option: AcpSelect | undefined): acp.SessionConfigSelectOption[] {
  return (option?.options ?? []).flatMap((row) => ('options' in row ? row.options : [row]));
}

function textOf(block: acp.ContentBlock): string {
  return block.type === 'text' ? block.text : '';
}

function toolName(call: { kind?: acp.ToolKind | null; title?: string | null }): string {
  return call.kind ?? 'tool';
}

function mapKind(kind: acp.ToolKind | null | undefined): ToolKind {
  if (kind === undefined || kind === null || kind === 'switch_mode') return 'other';
  return kind;
}

function outputOf(update: acp.ToolCallUpdate): string {
  const parts: string[] = [];
  for (const item of update.content ?? []) {
    if (item.type === 'content') parts.push(textOf(item.content));
    else if (item.type === 'diff') parts.push(`--- ${item.path}\n${item.newText}`);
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

function mapStopReason(reason: acp.StopReason, signal: AbortSignal): StopReason {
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

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : JSON.stringify(error);
}
