import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { choosePermissionOption, type EventPayload } from '@app/protocol';
import { AgentProcess, agentEnvironment, agentFailure } from './agent-process.js';
import type {
  AgentDriver,
  AgentSession,
  DriverSessionContext,
  PermissionOption,
  TurnContext,
  TurnResult,
} from './agent-driver.js';
import { JsonLineRpc, RpcRequestError } from './json-line-rpc.js';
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

/** Item shapes the driver reads (subset of the app-server v2 protocol). */
interface CodexItem {
  type: string;
  id: string;
  text?: string;
  command?: string;
  cwd?: string;
  status?: string;
  aggregatedOutput?: string | null;
  exitCode?: number | null;
  changes?: { path: string; diff?: string }[];
  server?: string;
  tool?: string;
  query?: string;
}

interface TurnInfo {
  id: string;
  status: 'completed' | 'interrupted' | 'failed' | 'inProgress';
  error?: { message?: string } | null;
}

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
    const codexHome = this.options.codexHome ?? join(this.dataDir, 'codex-home');
    let connection = this.options.connect?.(ctx.workdir);
    if (connection === undefined) {
      await prepareCodexHome(codexHome);
      const process = new AgentProcess(
        CODEX_COMMAND,
        ['app-server'],
        ctx.workdir,
        agentEnvironment(this.options.env ?? globalThis.process.env, { CODEX_HOME: codexHome }, [
          'OPENAI_API_KEY',
          'CODEX_API_KEY',
        ]),
      );
      connection = { ...process.nodeStreams(), process };
    }
    const session = new CodexSession(ctx, connection.process);
    try {
      await session.open(connection.input, connection.output);
    } catch (error) {
      await session.close();
      throw agentFailure('codex', error, connection.process);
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
  private threadId: string | null = null;
  private loggedIn = false;
  private turn: CodexTurn | null = null;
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
      onRequest: (method, params) => this.onRequest(method, params),
      onNotification: (method, params) => {
        this.onNotification(method, params);
      },
    });
    this.rpc = rpc;
    await rpc.request('initialize', {
      clientInfo: { name: 'orch-runner', title: 'Orchestrator runner', version: RUNNER_VERSION },
      capabilities: { experimentalApi: false },
    });
    rpc.notify('initialized', {});
    const account = await rpc.request<{ account: unknown; requiresOpenaiAuth: boolean }>(
      'account/read',
      {},
    );
    this.loggedIn = account.account !== null || !account.requiresOpenaiAuth;
    const started = await rpc.request<{ thread: { id: string } }>('thread/start', {
      cwd: this.ctx.workdir,
      ...CODEX_THREAD_SETTINGS,
    });
    this.threadId = started.thread.id;
    this.ctx.log.info('codex thread started', {
      sessionId: this.ctx.sessionId,
      loggedIn: this.loggedIn,
    });
  }

  async runTurn(turn: TurnContext): Promise<TurnResult> {
    const rpc = this.rpc;
    const threadId = this.threadId;
    if (rpc === null || threadId === null) throw new Error('Codex session is not open');
    if (!this.loggedIn) await this.login(rpc, turn);
    const state = new CodexTurn(turn);
    this.turn = state;
    const onAbort = (): void => {
      if (state.codexTurnId !== null) {
        void rpc
          .request('turn/interrupt', { threadId, turnId: state.codexTurnId })
          .catch(() => undefined);
      }
    };
    turn.signal.addEventListener('abort', onAbort, { once: true });
    try {
      const started = await rpc.request<{ turn: TurnInfo }>('turn/start', {
        threadId,
        input: [{ type: 'text', text: turn.text }],
      });
      state.codexTurnId = started.turn.id;
      if (turn.signal.aborted) onAbort();
      const finished = await Promise.race([state.completed, rpc.ended.then(() => null)]);
      if (finished === null) throw new Error('codex app-server exited during the turn');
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
      throw agentFailure('codex', error, this.process);
    } finally {
      turn.signal.removeEventListener('abort', onAbort);
      this.turn = null;
    }
  }

  async close(): Promise<void> {
    this.rpc?.close();
    this.rpc = null;
    await this.process?.stop();
  }

  /**
   * Device-code login with the user's ChatGPT account, shown in the session.
   *
   * @param rpc - App-server connection.
   * @param turn - Turn that needs the login (to show the code and honour cancel).
   */
  private async login(rpc: JsonLineRpc, turn: TurnContext): Promise<void> {
    const started = await rpc.request<{
      loginId: string;
      verificationUrl: string;
      userCode: string;
    }>('account/login/start', { type: 'chatgptDeviceCode' });
    const messageId = `${turn.turnId}-login`;
    turn.emit({
      type: 'assistant.delta',
      payload: {
        turnId: turn.turnId,
        messageId,
        text:
          `Codex is not logged in. Open ${started.verificationUrl} and enter the code ` +
          `${started.userCode} to sign in with your ChatGPT account. ` +
          'The turn continues once you are logged in.\n\n',
      },
    });
    const result = await new Promise<{ success: boolean; error: string | null }>((resolve) => {
      const timer = setTimeout(() => {
        resolve({ success: false, error: 'login timed out' });
      }, LOGIN_TIMEOUT_MS);
      const abort = (): void => {
        resolve({ success: false, error: 'turn cancelled' });
      };
      turn.signal.addEventListener('abort', abort, { once: true });
      this.loginWaiters.set(started.loginId, (success, error) => {
        clearTimeout(timer);
        turn.signal.removeEventListener('abort', abort);
        resolve({ success, error });
      });
    });
    this.loginWaiters.delete(started.loginId);
    if (!result.success) {
      void rpc.request('account/login/cancel', { loginId: started.loginId }).catch(() => undefined);
      throw new Error(`Codex login failed: ${result.error ?? 'unknown error'}`);
    }
    this.loggedIn = true;
  }

  private onNotification(method: string, params: unknown): void {
    const p = (params ?? {}) as Record<string, unknown>;
    if (method === 'account/login/completed') {
      const waiter = this.loginWaiters.get(String(p.loginId));
      waiter?.(p.success === true, typeof p.error === 'string' ? p.error : null);
      return;
    }
    if (p.threadId !== undefined && p.threadId !== this.threadId) return;
    this.turn?.onNotification(method, p);
  }

  private async onRequest(method: string, params: unknown): Promise<unknown> {
    const p = (params ?? {}) as Record<string, unknown>;
    if (
      method !== 'item/commandExecution/requestApproval' &&
      method !== 'item/fileChange/requestApproval'
    ) {
      throw new RpcRequestError(method, { code: -32601, message: `${method} is not supported` });
    }
    const state = this.turn;
    if (state === null || state.turn.signal.aborted) return { decision: 'cancel' };
    const itemId = String(p.itemId);
    const command = typeof p.command === 'string' ? p.command : null;
    state.ensureTool({
      type: method.includes('fileChange') ? 'fileChange' : 'commandExecution',
      id: itemId,
      ...(command === null ? {} : { command }),
    });
    try {
      const answer = await state.turn.requestPermission({
        toolCallId: itemId,
        title: command !== null ? `Run \`${command}\`` : 'Apply file changes',
        description: typeof p.reason === 'string' ? p.reason : null,
        options: APPROVAL_OPTIONS,
      });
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
  private resolveCompleted: (turn: TurnInfo) => void = () => undefined;
  /** Resolves with the final turn when `turn/completed` arrives. */
  readonly completed: Promise<TurnInfo>;
  private readonly streamedMessages = new Set<string>();
  private readonly openTools = new Set<string>();
  private readonly announcedTools = new Set<string>();

  constructor(readonly turn: TurnContext) {
    this.completed = new Promise((resolve) => {
      this.resolveCompleted = resolve;
    });
  }

  onNotification(method: string, p: Record<string, unknown>): void {
    const turnId = this.turn.turnId;
    switch (method) {
      case 'item/agentMessage/delta': {
        const itemId = String(p.itemId);
        this.streamedMessages.add(itemId);
        this.emitText('assistant.delta', itemId, p.delta);
        return;
      }
      case 'item/reasoning/summaryTextDelta':
      case 'item/reasoning/textDelta':
        this.emitText('reasoning.delta', String(p.itemId), p.delta);
        return;
      case 'item/started':
        this.ensureTool(p.item as CodexItem);
        return;
      case 'item/completed': {
        const item = p.item as CodexItem;
        if (item.type === 'agentMessage' && !this.streamedMessages.has(item.id)) {
          this.emitText('assistant.delta', item.id, item.text);
        }
        if (this.openTools.has(item.id)) this.emitResult(item);
        return;
      }
      case 'error': {
        const error = (p.error ?? {}) as { message?: string };
        if (p.willRetry === true) return;
        this.turn.emit({
          type: 'agent.error',
          payload: {
            turnId,
            message: error.message ?? 'Codex error',
            code: 'codex_error',
            fatal: false,
          },
        });
        return;
      }
      case 'turn/completed': {
        const info = p.turn as TurnInfo;
        if (this.codexTurnId === null || info.id === this.codexTurnId) this.resolveCompleted(info);
        return;
      }
      default:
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
      output = (item.changes ?? []).map((c) => c.diff ?? c.path).join('\n');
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
