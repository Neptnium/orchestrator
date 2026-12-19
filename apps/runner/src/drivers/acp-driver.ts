import { addAbortListener } from 'node:events';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import * as acp from '@agentclientprotocol/sdk/unstable';
import { z } from 'zod';
import {
  AGENT_DRIVER_DEFINITIONS,
  AgentModelSchema,
  choosePermissionOption,
  DEFAULT_PLAN_ID,
  LocalIdSchema,
  MAX_AGENT_MODELS,
  MAX_PLAN_ENTRIES,
  ModelIdSchema,
  PlanEntrySchema,
  type PlanEntry,
  type AgentDriverId,
} from '@app/protocol';
import {
  FatalDriverError,
  type AgentDriver,
  type AgentModelCatalog,
  type AgentSession,
  type AgentSettings,
  type DriverSessionContext,
  type TurnContext,
  type TurnResult,
} from './agent-driver.js';
import { AgentProcess, agentEnvironment, agentFailure } from './agent-process.js';
import {
  describeInput,
  mapStopReason,
  promptBlocks,
  reportAcpTurnError,
  TurnState,
} from './claude-code-driver.js';
import { resolveMcpServers } from './project-mcp.js';
import { RUNNER_VERSION } from '../version.js';

const LegacyModels = z.object({
  models: z.object({
    currentModelId: ModelIdSchema,
    availableModels: z.array(z.object({ modelId: ModelIdSchema, name: z.string() })),
  }),
});
const TokenUsage = z.object({ inputTokens: z.int().min(0), outputTokens: z.int().min(0) });
const AcpStopReason = z.enum([
  'end_turn',
  'cancelled',
  'refusal',
  'max_tokens',
  'max_turn_requests',
]);

/** CLI-specific options for a stdio ACP v1 agent. */
export interface AcpDriverConfig {
  /** Product driver ID. */
  id: AgentDriverId;
  /** Executable and its ACP arguments. */
  command: [string, ...string[]];
  /** Prepares an isolated CLI configuration and returns its environment. */
  environment(ctx: DriverSessionContext, stateDir: string): Record<string, string>;
  /** Optional non-interactive ACP authentication method. */
  authMethod?: string;
  /** Optional required agent approval mode. */
  permissionMode?: string;
  /** Filters the advertised catalog to models this session can reach. */
  acceptsModel?(ctx: DriverSessionContext, model: string): boolean;
  /** Resolves the preferred default when the CLI reports a different selection on resume. */
  defaultModel?(ctx: DriverSessionContext): string;
  /** Reads a plan from a vendor tool update, if the tool reports one. */
  planFromTool?(update: acp.ToolCallUpdate): PlanEntry[] | undefined;
}

/** Drives a CLI through ACP v1 over stdio. */
export class AcpDriver implements AgentDriver {
  readonly id: AgentDriverId;
  /** Display metadata of this CLI's driver. */
  get definition() {
    return AGENT_DRIVER_DEFINITIONS[this.id];
  }

  constructor(
    private readonly config: AcpDriverConfig,
    private readonly dataDir: string,
  ) {
    this.id = config.id;
  }

  async startSession(ctx: DriverSessionContext): Promise<AgentSession> {
    const stateDir = join(this.dataDir, 'runner', this.id, ctx.sessionId);
    await mkdir(stateDir, { recursive: true, mode: 0o700 });
    ctx.startupSignal?.throwIfAborted();
    const env = agentEnvironment(process.env, {
      ...ctx.env,
      ...ctx.credential,
      ...this.config.environment(ctx, stateDir),
    });
    const [command, ...args] = this.config.command;
    const processHandle = new AgentProcess(command, args, ctx.workdir, env, ctx.agentStopGraceMs);
    const session = new AcpSession(this.config, ctx, processHandle);
    try {
      await session.open(join(stateDir, 'conversation'));
      return session;
    } catch (error) {
      await session.close();
      if (error instanceof FatalDriverError) throw error;
      throw agentFailure(this.id, error, processHandle);
    }
  }
}

class AcpSession implements AgentSession {
  private readonly connection: acp.ClientConnection;
  private sessionId: string | null = null;
  private capabilities: acp.PromptCapabilities = {};
  private turn: TurnState | null = null;
  private closed = false;
  private ready = false;
  private supportsClose = false;
  private wrongMode = false;
  private catalog: AgentModelCatalog | null = null;
  private defaultModel: string | null = null;
  private modelOption: string | null = null;
  private readonly inlineBudget = { bytes: 12 * 1024 * 1024, visuals: 20 };

  constructor(
    private readonly config: AcpDriverConfig,
    private readonly ctx: DriverSessionContext,
    private readonly process: AgentProcess,
  ) {
    const app = acp
      .client({ name: 'orch-runner' })
      .onNotification(acp.methods.client.session.update, ({ params }) => {
        if (params.sessionId === this.sessionId) this.update(params.update);
      })
      .onRequest(acp.methods.client.session.requestPermission, ({ params }) =>
        this.permission(params),
      );
    const { input, output } = process.streams();
    this.connection = app.connect(acp.ndJsonStream(input, output));
    void this.connection.closed.then(() => {
      if (!this.closed && this.ready) {
        this.ctx.onFatal?.(new FatalDriverError('The ACP agent connection closed', 'agent_exited'));
      }
    });
  }

  async open(file: string): Promise<void> {
    const { startupSignal } = this.ctx;
    using _abort =
      startupSignal &&
      addAbortListener(startupSignal, () => {
        this.connection.close();
      });
    const peer = this.connection.agent;
    const hello = await peer.request(acp.methods.agent.initialize, {
      protocolVersion: acp.PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'orch-runner', version: RUNNER_VERSION },
    });
    if (hello.protocolVersion !== acp.PROTOCOL_VERSION)
      throw new Error('Unsupported ACP protocol version');
    this.capabilities = hello.agentCapabilities?.promptCapabilities ?? {};
    this.supportsClose = hello.agentCapabilities?.sessionCapabilities?.close != null;
    if (this.config.authMethod !== undefined) {
      await peer.request(acp.methods.agent.authenticate, { methodId: this.config.authMethod });
    }
    const params = {
      cwd: this.ctx.workdir,
      mcpServers: resolveMcpServers(
        this.ctx.mcp,
        hello.agentCapabilities?.mcpCapabilities ?? {},
      ).map((server): acp.McpServer =>
        server.type === 'stdio'
          ? {
              name: server.name,
              command: server.command,
              args: server.args,
              env: Object.entries(server.env).map(([name, value]) => ({ name, value })),
            }
          : {
              ...server,
              headers: Object.entries(server.headers).map(([name, value]) => ({ name, value })),
            },
      ),
    };
    const saved = await readFile(file, 'utf8').catch((error: unknown) => {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null;
      throw error;
    });
    let opened: acp.LoadSessionResponse;
    if (saved !== null) {
      if (hello.agentCapabilities?.loadSession !== true)
        throw new Error('Agent cannot load its saved conversation');
      this.sessionId = LocalIdSchema.parse(saved);
      opened = await peer.request(acp.methods.agent.session.load, {
        ...params,
        sessionId: this.sessionId,
      });
    } else {
      const created = await peer.request<acp.NewSessionResponse>(
        acp.methods.agent.session.new,
        params,
      );
      this.sessionId = LocalIdSchema.parse(created.sessionId);
      opened = created;
    }
    this.readModels(opened);
    const required = this.config.permissionMode;
    if (required !== undefined) {
      if (!opened.modes?.availableModes.some(({ id }) => id === required)) {
        throw new FatalDriverError(
          'The agent does not offer its manual approval mode',
          'permission_mode_unavailable',
        );
      }
      if (opened.modes.currentModeId !== required) {
        this.wrongMode = false;
        await peer.request(acp.methods.agent.session.setMode, {
          sessionId: this.sessionId,
          modeId: required,
        });
      }
      if (this.wrongMode)
        throw new FatalDriverError(
          'The agent refused manual approval',
          'permission_mode_unavailable',
        );
    }
    if (saved === null) {
      await writeFile(file + '.tmp', this.sessionId, { mode: 0o600 });
      await rename(file + '.tmp', file);
    }
    this.ready = true;
  }

  private readModels(response: acp.LoadSessionResponse): void {
    const selection = response.configOptions?.find(
      (option): option is acp.SessionConfigOption & acp.SessionConfigSelect =>
        option.type === 'select' && option.category === 'model',
    );
    const legacy = LegacyModels.safeParse(response).data?.models;
    const currentModelId = selection?.currentValue ?? legacy?.currentModelId ?? null;
    const rows =
      selection === undefined
        ? (legacy?.availableModels ?? []).map(({ modelId, name }) => ({ value: modelId, name }))
        : selection.options.flatMap((row) => ('options' in row ? row.options : [row]));
    if (rows.length === 0) return;
    this.modelOption = selection?.id ?? null;
    this.defaultModel ??= this.config.defaultModel?.(this.ctx) ?? currentModelId;
    const models = rows
      .filter(({ value }) => this.config.acceptsModel?.(this.ctx, value) ?? true)
      .flatMap(({ value, name }) => {
        const parsed = AgentModelSchema.safeParse({
          id: value,
          label: name,
          isDefault: value === this.defaultModel,
        });
        return parsed.success ? [parsed.data] : [];
      })
      .slice(0, MAX_AGENT_MODELS);
    this.catalog = { models, currentModelId };
    if (this.ready) this.ctx.onModelsChanged?.();
  }

  modelCatalog(): AgentModelCatalog | null {
    return this.catalog;
  }

  async configure({ model, effort }: AgentSettings): Promise<void> {
    if (effort !== null)
      throw new Error('This ACP driver uses the model’s default reasoning effort');
    const sessionId = this.sessionId;
    const modelId = model ?? this.defaultModel;
    if (sessionId === null || modelId === null || modelId === this.catalog?.currentModelId) return;
    if (!(this.config.acceptsModel?.(this.ctx, modelId) ?? true)) {
      throw new Error(
        'This session uses another model provider. Choose the provider when creating a session.',
      );
    }
    if (!this.catalog?.models.some(({ id }) => id === modelId))
      throw new Error('The agent did not offer this model');
    if (this.modelOption === null) {
      await this.connection.agent.request('session/set_model', { sessionId, modelId });
    } else {
      const result = await this.connection.agent.request(
        acp.methods.agent.session.setConfigOption,
        {
          sessionId,
          configId: this.modelOption,
          value: modelId,
        },
      );
      this.readModels(result);
      if (this.catalog.currentModelId !== modelId)
        throw new Error('The agent did not select this model');
    }
    this.catalog = { ...this.catalog, currentModelId: modelId };
    this.ctx.onModelsChanged?.();
  }

  async runTurn(turn: TurnContext): Promise<TurnResult> {
    const sessionId = this.sessionId;
    if (sessionId === null || this.closed) throw new Error('The ACP session is closed');
    if (this.wrongMode)
      throw new FatalDriverError('The agent left manual approval', 'permission_mode_changed');
    const interrupted = () => turn.signal.aborted;
    if (interrupted()) return { stopReason: 'cancelled', usage: null };
    const state = new TurnState(turn, () => undefined);
    const peer = this.connection.agent;
    this.turn = state;
    using _abort = addAbortListener(turn.signal, () => {
      void peer.notify(acp.methods.agent.session.cancel, { sessionId }).catch(() => undefined);
    });
    let succeeded = false;
    try {
      const prompt = await promptBlocks(turn, this.inlineBudget, this.capabilities);
      turn.signal.throwIfAborted();
      const response = await peer.request(acp.methods.agent.session.prompt, { sessionId, prompt });
      const reason = AcpStopReason.parse(response.stopReason);
      const stopReason = mapStopReason(reason, turn.signal);
      succeeded = stopReason === 'end_turn';
      return { stopReason, usage: TokenUsage.safeParse(response.usage).data ?? null };
    } catch (error) {
      if (interrupted()) return { stopReason: 'cancelled', usage: null };
      return reportAcpTurnError(turn, error, agentFailure(this.config.id, error, this.process));
    } finally {
      this.turn = null;
      await state.settle();
      state.finishOpenTools(succeeded ? 'completed' : 'failed');
    }
  }

  async close(): Promise<void> {
    if (
      !this.closed &&
      this.ready &&
      this.turn === null &&
      this.supportsClose &&
      this.sessionId !== null
    ) {
      this.closed = true;
      await this.connection.agent
        .request(
          acp.methods.agent.session.close,
          { sessionId: this.sessionId },
          { cancellationSignal: AbortSignal.timeout(500), stopWaitingOnCancel: true },
        )
        .catch(() => undefined);
    }
    this.closed = true;
    this.connection.close();
    await this.process.stop();
  }

  private async permission(
    params: acp.RequestPermissionRequest,
  ): Promise<acp.RequestPermissionResponse> {
    const state = this.turn;
    const cancelled = { outcome: { outcome: 'cancelled' as const } };
    if (params.sessionId !== this.sessionId || state === null) return cancelled;
    const mayAnswer = () => this.turn === state && !state.turn.signal.aborted && !this.wrongMode;
    if (!mayAnswer()) return cancelled;
    const toolCallId = state.ensureToolCall(params.toolCall);
    const options = params.options.map(({ optionId, kind, name }) => ({
      optionId,
      kind,
      label: name,
    }));
    try {
      const answer = await state.turn.requestPermission({
        toolCallId,
        title: params.toolCall.title ?? 'The agent asks for permission',
        description: describeInput(params.toolCall.rawInput),
        options,
      });
      if (!mayAnswer()) return cancelled;
      const choice = choosePermissionOption(options, answer.decision, answer.optionId);
      if (choice.optionId !== null)
        return { outcome: { outcome: 'selected', optionId: choice.optionId } };
    } catch {
      return cancelled;
    }
    return cancelled;
  }

  private update(update: acp.SessionUpdate): void {
    if (
      update.sessionUpdate === 'current_mode_update' &&
      this.config.permissionMode !== undefined
    ) {
      this.wrongMode = update.currentModeId !== this.config.permissionMode;
      if (this.ready && this.wrongMode) {
        this.ctx.onFatal?.(
          new FatalDriverError('The agent left manual approval', 'permission_mode_changed'),
        );
      }
    }
    if (update.sessionUpdate === 'config_option_update') this.readModels(update);
    const entries =
      update.sessionUpdate === 'plan'
        ? update.entries
        : update.sessionUpdate === 'tool_call_update'
          ? this.config.planFromTool?.(update)
          : undefined;
    if (entries !== undefined && this.turn !== null) {
      this.turn.turn.emit({
        type: 'plan.updated',
        payload: {
          turnId: this.turn.turn.turnId,
          planId: DEFAULT_PLAN_ID,
          entries: entries.slice(0, MAX_PLAN_ENTRIES).flatMap((entry) => {
            const parsed = PlanEntrySchema.safeParse(entry);
            return parsed.success ? [parsed.data] : [];
          }),
          explanation: null,
        },
      });
    }
    this.turn?.onUpdate(update);
  }
}
