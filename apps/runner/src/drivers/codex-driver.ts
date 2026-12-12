import { addAbortListener } from 'node:events';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import {
  AGENT_EFFORTS,
  AgentModelSchema,
  choosePermissionOption,
  MAX_AGENT_MODELS,
  ModelIdSchema,
  type AgentModel,
  type EventPayload,
} from '@app/protocol';
import { z } from 'zod';
import { AgentProcess, agentEnvironment, agentFailure } from './agent-process.js';
import {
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

/** How long a device-code login may take before the turn fails. */
const LOGIN_TIMEOUT_MS = 15 * 60_000;
const MAX_EARLY_TURN_BYTES = 8 * 1024 * 1024;
const MAX_EARLY_TURN_MESSAGES = 256;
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
}

// The projections below cover the fields the driver reads from Codex 0.176.0.
const Id = z.string().min(1);
const InitializeResult = z.object({
  userAgent: z.string(),
  codexHome: z.string(),
  platformFamily: z.string(),
  platformOs: z.string(),
});
const AccountResult = z.object({
  account: z.object({ type: z.enum(['apiKey', 'chatgpt', 'amazonBedrock', 'gcp']) }).nullish(),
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
    }),
  ),
  nextCursor: Id.nullish(),
});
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

const Item = z.object({
  type: Id,
  id: Id,
  text: z.string().optional(),
  command: z.string().optional(),
  cwd: z.string().optional(),
  status: z.string().optional(),
  aggregatedOutput: z.string().nullish(),
  changes: z.array(z.object({ path: z.string(), diff: z.string() })).optional(),
  server: z.string().optional(),
  tool: z.string().optional(),
  query: z.string().optional(),
});
const TurnScope = z.object({ threadId: Id, turnId: Id });
const Delta = TurnScope.extend({ itemId: Id, delta: z.string() });
const TurnError = z.object({ message: z.string() });
const CompletedTurn = z.object({
  id: Id,
  status: z.enum(['completed', 'interrupted', 'failed']),
  error: TurnError.nullish(),
});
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
    method: z.literal('error'),
    params: TurnScope.extend({ error: TurnError, willRetry: z.boolean() }),
  }),
  z.object({
    method: z.literal('turn/completed'),
    params: z.object({ threadId: Id, turn: CompletedTurn }),
  }),
]);
const Approval = TurnScope.extend({ itemId: Id, reason: z.string().nullish() });
const CommandApproval = Approval.extend({ command: z.string().nullish() });

type CodexItem = z.infer<typeof Item>;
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
    const codexHome = this.options.codexHome ?? join(this.dataDir, 'codex-home');
    let connection = this.options.connect?.(ctx.workdir);
    if (connection === undefined) {
      await prepareCodexHome(codexHome);
      ctx.startupSignal?.throwIfAborted();
      const process = new AgentProcess(
        CODEX_COMMAND,
        ['app-server'],
        ctx.workdir,
        agentEnvironment(this.options.env ?? globalThis.process.env, { CODEX_HOME: codexHome }, [
          'OPENAI_API_KEY',
          'CODEX_API_KEY',
        ]),
        ctx.agentStopGraceMs,
      );
      connection = { ...process.nodeStreams(), process };
    }
    const session = new CodexSession(ctx, connection.process);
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

/** One Codex thread; at most one turn runs at a time. */
class CodexSession implements AgentSession {
  private rpc: JsonLineRpc | null = null;
  private fatal: FatalDriverError | null = null;
  private stopping: Promise<void> | null = null;
  private threadId: string | null = null;
  private loggedIn = false;
  private turn: CodexTurn | null = null;
  private models = new Map<string, { model: AgentModel; defaultEffort: string }>();
  private modelsKnown = false;
  private defaultModel: string | null = null;
  private defaultEffort: string | null = null;
  private currentModel: string | null = null;
  private settings: AgentSettings = { model: null, effort: null };
  private appliedSettings = this.settings;
  private rejectLogin: ((error: Error) => void) | null = null;
  private readonly loginWaiters = new Map<
    string,
    (success: boolean, error: string | null) => void
  >();

  constructor(
    private readonly ctx: DriverSessionContext,
    private readonly process: AgentProcess | null,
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
        capabilities: { experimentalApi: false },
      },
      InitializeResult,
    );
    rpc.notify('initialized', {});
    const account = await rpc.request('account/read', {}, AccountResult);
    this.loggedIn = account.account != null || !account.requiresOpenaiAuth;
    const started = await rpc.request(
      'thread/start',
      {
        cwd: this.ctx.workdir,
        ...CODEX_THREAD_SETTINGS,
      },
      ThreadStartResult,
    );
    this.threadId = started.thread.id;
    this.defaultModel = ModelIdSchema.safeParse(started.model).data ?? null;
    this.currentModel = this.defaultModel;
    this.defaultEffort = started.reasoningEffort ?? null;
    await this.refreshModels(rpc);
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
    const models = new Map<string, { model: AgentModel; defaultEffort: string }>();
    const cursors = new Set<string>();
    let cursor: string | undefined;
    try {
      do {
        const response = await rpc.request(
          'model/list',
          {
            cursor,
            limit: MAX_AGENT_MODELS,
          },
          ModelListResult,
        );
        for (const row of response.data) {
          if (row.hidden) continue;
          const model = AgentModelSchema.safeParse({
            id: row.model,
            label: row.displayName,
            isDefault: this.defaultModel === null ? row.isDefault : row.model === this.defaultModel,
            supportedEfforts: AGENT_EFFORTS.filter((effort) =>
              row.supportedReasoningEfforts.some(
                ({ reasoningEffort }) => reasoningEffort === effort,
              ),
            ),
          });
          if (model.success)
            models.set(model.data.id, {
              model: model.data,
              defaultEffort: row.defaultReasoningEffort,
            });
          if (models.size === MAX_AGENT_MODELS) break;
        }
        cursor = response.nextCursor ?? undefined;
        if (cursor === undefined || cursors.has(cursor) || cursors.size >= MAX_AGENT_MODELS) break;
        cursors.add(cursor);
      } while (models.size < MAX_AGENT_MODELS);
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

  private validateSettings({ model, effort }: AgentSettings): void {
    if (this.models.size === 0) return;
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
  }

  private async startTurn(
    rpc: JsonLineRpc,
    threadId: string,
    turn: TurnContext,
  ): Promise<z.output<typeof TurnStartResult>> {
    const params = { threadId, input: [{ type: 'text', text: turn.text }] };
    const { model, effort } = this.settings;
    const changed = this.settings !== this.appliedSettings;
    if (!changed) return rpc.request('turn/start', params, TurnStartResult);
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
      turn.signal.throwIfAborted();
      const started = await rpc.request(
        'turn/start',
        {
          ...params,
          model: modelOverride,
          effort: effortOverride,
        },
        TurnStartResult,
      );
      this.appliedSettings = this.settings;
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
          message: 'Codex could not apply the requested model settings',
          code: 'model_unavailable',
          fatal: false,
        },
      });
      return rpc.request('turn/start', params, TurnStartResult);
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
      await this.refreshModels(rpc);
      turn.signal.throwIfAborted();
      this.throwIfFatal();
    }
    const state = new CodexTurn(turn);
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
          return { stopReason: 'end_turn', usage: null };
        case 'interrupted':
          return { stopReason: 'cancelled', usage: null };
        default:
          throw new Error(`Codex turn failed: ${finished.error?.message ?? 'unknown error'}`);
      }
    } catch (error) {
      state.finishOpenTools();
      throw this.fatal ?? agentFailure('codex', error, this.process);
    } finally {
      turn.signal.removeEventListener('abort', onAbort);
      this.turn = null;
      state.flushEarlyMessages();
    }
  }

  async close(): Promise<void> {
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
  private finished = false;
  private resolveCompleted: (result: TurnInfo | RpcError) => void = () => undefined;
  /** Resolves with the final turn or with a connection failure. */
  readonly completed: Promise<TurnInfo | RpcError>;
  private readonly earlyMessages: (() => void)[] = [];
  private earlyBytes = 0;
  private readonly streamedMessages = new Set<string>();
  private readonly openTools = new Set<string>();
  private readonly announcedTools = new Set<string>();

  constructor(readonly turn: TurnContext) {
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
      case 'item/reasoning/textDelta':
        this.emitText('reasoning.delta', params.itemId, params.delta);
        return;
      case 'item/started':
        this.ensureTool(params.item);
        return;
      case 'item/completed': {
        const { item } = params;
        if (item.type === 'agentMessage' && !this.streamedMessages.has(item.id)) {
          this.emitText('assistant.delta', item.id, item.text);
        }
        if (this.openTools.has(item.id)) this.emitResult(item);
        return;
      }
      case 'error': {
        if (params.willRetry) return;
        this.turn.emit({
          type: 'agent.error',
          payload: {
            turnId,
            message: params.error.message,
            code: 'codex_error',
            fatal: false,
          },
        });
        return;
      }
      case 'turn/completed':
        this.finish(params.turn);
        return;
    }
  }

  /**
   * Emits `tool.call` for an item that represents a tool, once.
   *
   * @param item - Codex item.
   */
  ensureTool(item: CodexItem): void {
    const kind = toolKind(item.type);
    if (kind === null || this.announcedTools.has(item.id)) return;
    this.announcedTools.add(item.id);
    this.openTools.add(item.id);
    this.turn.emit({
      type: 'tool.call',
      payload: {
        turnId: this.turn.turnId,
        toolCallId: item.id,
        name: item.type,
        title: toolTitle(item),
        kind,
        input: toolInput(item),
      },
    });
  }

  /** Closes tools still open when the turn ends. */
  finishOpenTools(): void {
    for (const id of [...this.openTools]) {
      this.emitResult({
        type: 'unknown',
        id,
        status: 'failed',
        aggregatedOutput: 'No result: the turn ended',
      });
    }
  }

  private emitResult(item: CodexItem): void {
    this.openTools.delete(item.id);
    const failed = item.status === 'failed' || item.status === 'declined';
    let output = item.aggregatedOutput ?? '';
    if (item.type === 'fileChange')
      output = (item.changes ?? []).map((change) => change.diff).join('\n');
    if (item.status === 'declined' && output === '') output = 'Declined';
    this.turn.emit({
      type: 'tool.result',
      payload: {
        turnId: this.turn.turnId,
        toolCallId: item.id,
        status: failed ? 'failed' : 'completed',
        output,
      },
    });
  }

  private emitText(
    type: 'assistant.delta' | 'reasoning.delta',
    messageId: string,
    text: unknown,
  ): void {
    if (typeof text !== 'string' || text === '') return;
    this.turn.emit({ type, payload: { turnId: this.turn.turnId, messageId, text } });
  }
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
    case 'webSearch':
      return { query: item.query ?? null };
    default:
      return null;
  }
}
