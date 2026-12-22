/**
 * The `AgentDriver` interface: how the runner drives one kind of coding agent.
 *
 * This is one of the project's four pluggable interfaces (with
 * `SandboxProvider`, `EventBus` and `BlobStore`). It is the template for the
 * real drivers that come later: Claude Code over ACP (Agent Client Protocol)
 * and Codex over `codex app-server`.
 *
 * ## Division of work
 *
 * The runner owns everything that is the same for every agent: event
 * numbering (`seq`), the on-disk buffer, turn boundaries (`turn.started`,
 * `turn.completed`), the prompt queue, permission bookkeeping
 * (`permission.requested`, `permission.resolved`) and cancellation. A driver
 * only translates between its agent and a small set of structured calls:
 *
 * - {@link AgentDriver.startSession} once per attached session,
 * - {@link AgentSession.runTurn} once per prompt, never concurrently for one
 *   session (the runner queues prompts),
 * - {@link TurnContext.emit} for what the agent produces (text chunks, tool
 *   calls and results, non-fatal errors),
 * - {@link TurnContext.requestPermission} when the agent needs the user's
 *   approval, which maps directly onto ACP's client `session/request_permission`
 *   and Codex app-server approval requests.
 *
 * ## Writing a driver
 *
 * 1. Implement {@link AgentDriver} and {@link AgentSession} in
 *    `src/drivers/<name>-agent-driver.ts`.
 * 2. Add a branch to `createDriver` in `src/drivers/registry.ts`.
 * 3. Honour {@link TurnContext.signal}: when it aborts, stop the agent's turn
 *    (ACP `session/cancel`, Codex `turn/interrupt`) and return or throw
 *    promptly. The runner reports the turn as `cancelled` whatever is
 *    returned or thrown after an abort.
 * 4. Throw from `runTurn` only for failures; the runner turns the exception
 *    into an `agent.error` event and a `turn.completed` with `error`.
 *
 * @packageDocumentation
 */
import type {
  AgentDriverId,
  AgentEffort,
  AgentModel,
  AgentOptionName,
  AgentOptions,
  ApprovalMode,
  AttachmentRef,
  EventPayload,
  EventPayloadInput,
  ModelGatewayApi,
  PromptSource,
} from '@app/protocol';
import type { DriverMcpSettings } from './project-mcp.js';
import type { Logger } from '../log.js';

/** Event types a driver may emit; every other type is written by the runner itself. */
export const DRIVER_EVENT_TYPES = [
  'assistant.delta',
  'reasoning.delta',
  'tool.call',
  'tool.updated',
  'tool.result',
  'agent.error',
  'action.refused',
  'plan.updated',
  'task.started',
  'task.updated',
  'task.ended',
  'usage.updated',
] as const;

/** One of {@link DRIVER_EVENT_TYPES}. */
export type DriverEventType = (typeof DRIVER_EVENT_TYPES)[number];

/**
 * An event body produced by a driver, before the runner numbers it.
 *
 * @remarks
 * Payloads use the protocol's input types, so optional fields with defaults
 * (for example `truncated` and `blobKey` of `tool.result`) may be omitted.
 * The runner validates every payload against the protocol schema; an invalid
 * payload makes {@link TurnContext.emit} throw.
 */
export type DriverEvent = {
  [T in DriverEventType]: { type: T; payload: EventPayloadInput<T> };
}[DriverEventType];

/** A choice offered to the user in a permission request (ACP permission option). */
export type PermissionOption = EventPayload<'permission.requested'>['options'][number];

/** What a driver asks the user to approve. */
export interface PermissionRequest {
  /** Tool call the request is about (already emitted as `tool.call`), or null. */
  toolCallId: string | null;
  /** Short title shown to the user, for example "Run `npm test`". */
  title: string;
  /** Longer explanation, or null. */
  description: string | null;
  /** Options offered to the user; at least one. */
  options: PermissionOption[];
}

/**
 * Driver events that may arrive independently of the prompt lifecycle.
 *
 * @remarks
 * `agent.error` is for non-fatal notices only, for example an agent option
 * the agent turned off on its own; a fatal error goes through
 * {@link DriverSessionContext.onFatal}.
 */
export type DriverSessionEvent = Extract<
  DriverEvent,
  {
    type:
      | 'plan.updated'
      | 'task.started'
      | 'task.updated'
      | 'task.ended'
      | 'usage.updated'
      | 'agent.error';
  }
>;

/** The user's answer to a {@link PermissionRequest}. */
export interface PermissionDecision {
  /** Whether the agent may proceed. */
  decision: 'allow' | 'deny';
  /**
   * Option chosen, one of the request's `optionId`s, or null when none
   * matched (for example a cancelled turn).
   */
  optionId: string | null;
}

/** Why a turn ended (ACP stop reasons plus `error`). */
export type StopReason = EventPayload<'turn.completed'>['stopReason'];

/** Token usage of a turn, as reported by the agent. */
export type TokenUsage = NonNullable<EventPayload<'turn.completed'>['usage']>;

/**
 * Who decides on the agent's actions in the session's approval mode, as
 * {@link AgentSession.applyApprovalMode} reports it.
 *
 * @remarks
 * `agent`: the agent's own safe/unsafe judgement (Claude Code's auto mode)
 * lets actions through, and what it still asks reaches the person, never
 * the runner's fixed rule. `rule`: the agent asks about every action and the
 * runner's fixed rule (`decideApproval`) answers or asks the person.
 */
export interface ApprovalDecider {
  /** Who decides. */
  decider: 'agent' | 'rule';
  /**
   * A notice for the session, once, when the agent's own judgement was
   * asked for and is not available (the fixed rule decides instead).
   */
  notice?: string;
}

/** Result of {@link AgentSession.runTurn}. */
export interface TurnResult {
  /** Why the turn ended. */
  stopReason: StopReason;
  /** Token usage, or null when the agent does not report it. */
  usage: TokenUsage | null;
}

/** A verified prompt attachment available as a local file in the sandbox. */
export interface DriverAttachment extends AttachmentRef {
  /** Absolute path outside the workspace. */
  readonly path: string;
}

/** Everything a driver gets for one turn. */
export interface TurnContext {
  /** Runner-chosen turn id; put it in the `turnId` of every emitted payload. */
  readonly turnId: string;
  /** The user's prompt. */
  readonly text: string;
  /**
   * Where the prompt comes from when the user did not type it (a review
   * request, review comments, an automatic fix); absent: the user typed it.
   */
  readonly source?: PromptSource;
  /** Verified files from the prompt command, in prompt order. */
  readonly attachments?: readonly DriverAttachment[];
  /**
   * Aborted when the user cancels the turn, the session is detached or the
   * runner stops. Pending {@link TurnContext.requestPermission} calls resolve
   * as `deny` at the same moment.
   */
  readonly signal: AbortSignal;
  /**
   * Records an event produced by the agent. The runner validates the payload,
   * numbers it, appends it to the on-disk buffer and sends it, in call order.
   *
   * @param event - The event body.
   * @param writerId - Logical writer for text from a driver that interleaves
   * writers. Omit for a single ordered writer of each text kind.
   * @throws Error when the payload does not match the protocol schema.
   */
  emit(event: DriverEvent, writerId?: string): void;
  /**
   * Asks the user for permission and waits for the answer. The runner emits
   * `permission.requested`, then `permission.resolved` when the user answers
   * or the turn is cancelled (then the decision is `deny`).
   *
   * @param request - What to approve.
   * @returns The user's decision.
   */
  requestPermission(request: PermissionRequest): Promise<PermissionDecision>;
}

/** Per-session context given to {@link AgentDriver.startSession}. */
export interface DriverSessionContext {
  /** Session id (UUID). */
  sessionId: string;
  /** Working directory of the agent: the cloned repository or the empty workspace. */
  workdir: string;
  /** Conversation metadata on the session's persistent volume. */
  conversation?: {
    /** Native id assigned by a previously started driver, if any. */
    id: string | undefined;
    /** Directory holding the session's persistent files. */
    directory: string;
    /** Persists the native conversation id before accepting the next turn. */
    saveId: (id: string) => Promise<void>;
  };
  /**
   * Environment variables the agent's processes need on top of the
   * driver's own: the runner's tools on `PATH` (`orch-pr`), the session id
   * and tool socket they use, and the variables that keep git from
   * prompting. Never a secret. Drivers add them to the environment of every
   * process they start for the agent.
   */
  env?: Readonly<Record<string, string>>;
  /**
   * The agent credential the server answered for this start (docs/protocol.md,
   * "Agent credential"): variables for the agent process's environment, for
   * example `CLAUDE_CODE_OAUTH_TOKEN`. Secret. A driver sets them in the
   * environment of the agent CLI it spawns, over anything else, and nowhere
   * else: not in a log, an event, a file or another process's environment.
   * Empty or absent when the session's driver needs none.
   */
  credential?: Readonly<Record<string, string>>;
  /**
   * Set when `credential` is a model gateway token (docs/protocol.md, "Model
   * gateway"): the driver points its CLI at this base URL, where the server
   * relays its model requests with the API key. Absent: the CLI talks to its
   * vendor as usual.
   */
  modelGateway?: {
    /** The vendor API the token opens. */
    api: ModelGatewayApi;
    /** The gateway's base URL for that API, as the sandbox reaches the server. */
    baseUrl: string;
  };
  /** In-memory project MCP settings for this start. */
  mcp?: DriverMcpSettings;
  /** Instructions for the session's browser tool, when available. */
  browserInstructions?: string;
  /** Instructions for requesting sandbox resources, when the tool is available. */
  resourceInstructions?: string;
  /** Session-local user instruction files and the Markdown they contain. */
  instructions?: {
    /** Home containing the generated `.claude/CLAUDE.md` and `.codex/AGENTS.md`. */
    home: string;
    /** File contents for a driver whose native config directory must stay elsewhere. */
    markdown: string;
  };
  /** Selection requested at attach or recovered after restart. */
  settings?: AgentSettings;
  /** Approval mode at startup, for drivers that require a specific mode. */
  approvalMode?: ApprovalMode;
  /** Triggers a new catalog report when the driver receives updated model information. */
  onModelsChanged?: () => void;
  /**
   * Reports agent options the agent turned off on its own after accepting
   * them (Claude Code refusing fast mode later). The runtime records the
   * options in effect, so the session shows them and a new driver instance
   * does not ask for the refused ones again.
   */
  onAgentOptionsRefused?: (names: readonly AgentOptionName[]) => void;
  /** Reports plan, task and account updates during or between turns. */
  emit?: (event: DriverSessionEvent) => void;
  /** Logger bound to the session. */
  log: Logger;
  /** Aborts the handshake on startup timeout or session shutdown. */
  startupSignal?: AbortSignal;
  /** Time between SIGTERM and SIGKILL for the agent process group. */
  agentStopGraceMs?: number;
  /**
   * Reports an error after which the driver must not run again (for example
   * the agent left the required permission mode between turns). The runtime
   * records a fatal `agent.error`, aborts any running turn and closes the
   * driver. Always provided by the runtime; optional for tests.
   */
  onFatal?: (error: FatalDriverError) => void;
}

/**
 * An error after which the session's driver must stop for good.
 *
 * @remarks
 * Thrown by `startSession` or `runTurn`, or passed to
 * {@link DriverSessionContext.onFatal}. The runtime records it as a fatal
 * `agent.error` with {@link FatalDriverError.code} and refuses later prompts,
 * instead of reporting a recoverable `driver_error`.
 */
export class FatalDriverError extends Error {
  /**
   * Creates the error.
   *
   * @param message - What happened, for the user.
   * @param code - Stable `agent.error` code, for example `permission_mode_changed`.
   */
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
    this.name = 'FatalDriverError';
  }
}

/**
 * The agent does not take one or more of the agent options it was asked for
 * (fast mode on a model without it, for example).
 *
 * @remarks
 * Thrown by `configure`, which has put back the selection it had before. The
 * runtime tells the user which option and why, then applies the same
 * selection without the options named here, so the model and the effort of
 * the request still apply: at agent start as between turns.
 */
export class AgentOptionsRefusedError extends Error {
  /**
   * Creates the error.
   *
   * @param names - The options the agent does not take.
   * @param message - Which and why, for the user.
   * @param options - The underlying error, as `cause`.
   */
  constructor(
    readonly names: readonly AgentOptionName[],
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'AgentOptionsRefusedError';
  }
}

/** Model, reasoning effort and agent options selected for the next turn. */
export interface AgentSettings {
  /** Null selects the driver's default model. */
  model: string | null;
  /** Null selects the default reasoning effort. */
  effort: AgentEffort | null;
  /**
   * Agent options that are on (normalized, see `normalizeAgentOptions`);
   * absent when none is. A driver that cannot apply one throws an
   * {@link AgentOptionsRefusedError} from `configure`.
   */
  agentOptions?: AgentOptions;
}

/** Model catalog reported by a running driver. */
export interface AgentModelCatalog {
  /** Available models and their supported efforts. */
  models: AgentModel[];
  /** Active model, when known. */
  currentModelId: string | null;
}

/**
 * A running agent conversation for one session.
 *
 * @remarks
 * For process-based agents this typically owns one child process (the ACP
 * agent or `codex app-server`) and one agent-side session.
 */
export interface AgentSession {
  /** Stops the requested task; rejects if the agent could not stop it. */
  stopTask?(taskId: string): Promise<void>;
  /** Latest model catalog, or null until the driver knows its options. */
  modelCatalog?(): AgentModelCatalog | null;
  /**
   * Applies settings while no turn is running. Throws if the driver cannot
   * apply them. The driver keeps its previous selection on failure.
   */
  configure?(settings: AgentSettings): Promise<void>;

  /**
   * Puts the agent in the permission mode that matches an approval mode,
   * before each turn and when the approval mode changes during one.
   *
   * @remarks
   * Only for an agent with its own judgement of safe actions (Claude Code's
   * auto mode, behind `auto`); any other mode keeps the agent asking about
   * every action. Without this method the fixed rule always decides.
   *
   * @param mode - The session's approval mode.
   * @returns Who decides from now on.
   * @throws FatalDriverError when the agent cannot be put back in a mode
   *   where it asks about every action.
   */
  applyApprovalMode?(mode: ApprovalMode): Promise<ApprovalDecider>;

  /**
   * Runs one prompt turn to completion. Never called concurrently for the
   * same session.
   *
   * @param turn - The turn's context.
   * @returns Why the turn ended and its token usage.
   * @throws Error on a driver or agent failure; the runner reports it as
   * `agent.error` and ends the turn with `error`.
   */
  runTurn(turn: TurnContext): Promise<TurnResult>;
  /**
   * Releases the agent (kills child processes, closes connections) within
   * the shutdown grace period. May be called while an aborted turn is still
   * waiting for the agent to respond.
   */
  close(): Promise<void>;
}

/**
 * A kind of coding agent the runner can drive.
 *
 * @remarks
 * Selected per session by the `driver` field of the `session.attach`
 * command, through `createDriver`.
 */
export interface AgentDriver {
  /** Identifier, as in the protocol's `AgentDriverId`. */
  readonly id: AgentDriverId;
  /**
   * Starts the agent for a session (spawn the CLI, create the agent session).
   * On startup abort, closes any connection and process opened so far.
   *
   * @param ctx - Session id, working directory and logger.
   * @returns The agent session.
   * @throws Error when the agent cannot start; the runner reports a fatal
   * `agent.error`.
   */
  startSession(ctx: DriverSessionContext): Promise<AgentSession>;
}
