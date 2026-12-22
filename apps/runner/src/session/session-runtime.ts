import { type KeyObject, randomUUID } from 'node:crypto';
import { addAbortListener } from 'node:events';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  AGENT_ACCOUNT_REVOKED,
  AGENT_DRIVER_OPTIONS,
  agentOptionsProblem,
  applyAgentOptionsPatch,
  choosePermissionOption,
  decideApproval,
  decideOrchestratorToolApproval,
  LEGACY_APPROVAL_MODE,
  MAX_PULL_REQUEST_BODY_LENGTH,
  MAX_PULL_REQUEST_TITLE_LENGTH,
  type ModelGatewayGrant,
  modelGatewayBaseUrl,
  normalizeAgentOptions,
  PULL_REQUEST_REQUEST_TIMEOUT_MS,
  type AgentOptionName,
  type ApprovalMode,
  type ToolKind,
  type EventPayload,
  parseEventPayload,
  type EventBody,
  type OrchestratorRequestMessage,
  type OrchestratorToolOp,
  type OrchestratorToolResult,
  type RunnerCommand,
  type ProjectRepository,
  WorkerReportPayloadSchema,
  type WorkerReportPayload,
  clampApprovalMode,
} from '@app/protocol';
import type { ArtifactUploads } from '../artifacts/uploads.js';
import { AttachmentUnavailableError, type AttachmentDownloads } from '../attachments/downloads.js';
import type { SessionBrowserHooks } from '../browser/browser-manager.js';
import type { BrowserSessionPort } from '../browser/session-browser.js';
import { DEFAULT_AGENT_DEADLINES, type AgentDeadlines } from '../config.js';
import {
  DRIVER_EVENT_TYPES,
  AgentOptionsRefusedError,
  FatalDriverError,
  type AgentSession,
  type AgentSettings,
  type AgentModelCatalog,
  type DriverEvent,
  type DriverAttachment,
  type DriverSessionEvent,
  type PermissionDecision,
  type PermissionOption,
  type PermissionRequest,
  type StopReason,
  type TokenUsage,
  type TurnContext,
  type TurnResult,
} from '../drivers/agent-driver.js';
import { DriverUnavailableError } from '../drivers/agent-process.js';
import { fetchAgentCredential } from '../environment/agent-credential.js';
import {
  fetchProjectEnvironment,
  ProjectEnvironmentPolicyRefusal,
  type ProjectEnvironment,
  EnvironmentDeliveryError,
  type EnvironmentEndpoint,
} from '../environment/project-environment.js';
import { SessionScripts, type ScriptWorkspace } from '../scripts/session-scripts.js';
import type { DriverFactory, DriverOptions } from '../drivers/registry.js';
import { errorMessage, type Logger } from '../log.js';
import { secrets } from '../secrets.js';
import { toolError } from '../orchestrator/requests.js';
import { WorkerActivity } from '../orchestrator/worker-activity.js';
import { TurnTextRedaction } from '../redaction/turn-text.js';
import { turnIdFor, type QueuedPrompt, type SessionStore } from '../store/session-store.js';
import { RUNNER_VERSION } from '../version.js';
import { GitCredentialBroker, type GitCredentialAction } from '../git/credential-broker.js';
import { GIT_NO_PROMPT_ENV } from '../git/git-command.js';
import { describePush, remoteBranchHead } from '../git/push-detection.js';
import {
  checkoutSessionBranch,
  commitOf,
  configureRepository,
  credentialHelperConfig,
  currentBranch,
  usesCredentialHelper,
} from '../git/repository.js';
import { agentToolEnvironment, credentialHelperCommand, type ToolPaths } from '../tools/install.js';
import { ReviewTurns } from '../reviews/review-turns.js';
import {
  cliCredentialRefusal,
  TOOL_EXIT_PENDING,
  TOOL_EXIT_USAGE,
  type ToolResponse,
} from '../tools/tool-protocol.js';
import {
  boundEventPayload,
  EventTooLargeError,
  MAX_EVENT_PAYLOAD_CHARS,
  sliceText,
} from './event-bounds.js';
import { DriverReattach } from './driver-reattach.js';
import { admitTurn } from './turn-admission.js';
import { agentInstructionsMarkdown, writeAgentInstructions } from './agent-instructions.js';
import { removeHandoffCredentials } from './handoff-credentials.js';
import { diffWorkspaceFiles, snapshotWorkspaceFiles } from './turn-files.js';
import { rememberWorkspace } from '../store/workspace-recovery.js';
import {
  cloneFailureMessage,
  cloneRepository,
  prepareLinkedWorkspace,
  repoDirName,
  workspaceRoot,
} from './workspace.js';

/** Message of the `agent.error` written for a turn interrupted by a runner restart. */
export const RESTARTED_DURING_TURN = 'runner restarted during the turn';

/** Longest error message copied into an event (git can be verbose). */
const MAX_ERROR_MESSAGE_LENGTH = 2000;

/** Room left for an event line's envelope (seq, type, ts) around its payload, in bytes. */
const EVENT_LINE_ENVELOPE_BYTES = 1024;

/** Deadline of one push detection (local git reads), in milliseconds. */
export const PUSH_DETECTION_TIMEOUT_MS = 30_000;

/** What a session needs for git: the runner's tools and the server's credential route. */
export interface SessionGitDeps {
  /** Where the runner's tools are. */
  tools: ToolPaths;
  /** Base URL of the server's HTTP API, `http(s)://host[:port][/prefix]`. */
  serverUrl: string;
  /** The sandbox's runner token, for the git credential route. */
  runnerToken: string;
  /** How long the pull request tool waits for the server; `PULL_REQUEST_REQUEST_TIMEOUT_MS` by default. */
  pullRequestTimeoutMs?: number;
  /** HTTP client of the credential route; the global `fetch` by default (tests). */
  fetch?: typeof fetch;
}

/** How a pull request the agent asked for was answered. */
type PullRequestOutcome =
  | {
      kind: 'linked';
      payload: EventPayload<'pull_request.linked'>;
      /** Web page of the pull request, when the server sent it (not in the event). */
      url?: string;
    }
  | { kind: 'failed'; payload: EventPayload<'pull_request.failed'> }
  | { kind: 'stopped' };

/** What a {@link SessionRuntime} needs from the runner. */
export interface SessionRuntimeDeps {
  /** The session's on-disk buffer. */
  store: SessionStore;
  /** Serialized size budget for driver events and file summaries, in UTF-8 bytes. */
  eventPayloadBytes?: number;
  /** Deadline override for each Git snapshot or diff, in milliseconds. */
  turnFilesDeadlineMs?: number;
  /**
   * How long the agent may take to confirm a change of approval mode during
   * a turn before the turn is stopped, in milliseconds
   * ({@link APPROVAL_SWITCH_TIMEOUT_MS} by default).
   */
  approvalSwitchTimeoutMs?: number;
  /** Runner data directory (the workspace lives under it). */
  dataDir: string;
  /** Serializes startup operations on this sandbox's shared Git repository. */
  serializeWorkspace?: <T>(prepare: () => Promise<T>) => Promise<T>;
  /** Builds the session's driver. */
  driverFactory: DriverFactory;
  /** Options passed to the driver factory. */
  driverOptions: DriverOptions;
  /** Startup and shutdown timing overrides. */
  agentDeadlines?: AgentDeadlines;
  /** Logger bound to the session. */
  log: Logger;
  /** Called after every event is on disk, so the runner can send it. */
  onEvent: (sessionId: string) => void;
  /**
   * Called once when the runtime stops on a storage failure, so the runner
   * can reload the session from disk (F01).
   */
  onStorageFailed?: (sessionId: string) => void;
  /**
   * Git credentials and the runner's tools; absent: git gets no credential
   * and the agent no tool (the branch is still created).
   */
  git?: SessionGitDeps;
  /** Runner-wide attachment downloader. */
  attachmentDownloads?: AttachmentDownloads;
  /** Server URL and runner token of the environment and agent credential routes. */
  environmentEndpoint?: EnvironmentEndpoint;
  /** Whether welcome advertised turn admission for this sandbox. */
  checkTurnAdmission?: () => boolean;
  /** Whether the server accepts sequenced worker updates. */
  workerUpdatesEnabled?: () => boolean;
  /** The sandbox's agent credential key; null or absent: no credential can be opened. */
  agentCredentialKey?: KeyObject | null;
  /** The session's browser, when the sandbox has one (see `browser/`). */
  browser?: SessionBrowserHooks;
  /** Instructions for the runnable sandbox resource command. */
  resourceInstructions?: string;
  /** Whether worker management is runnable in this sandbox. */
  workerToolAvailable?: boolean;
  /** Wake attempt whose driver readiness must be reported to the server. */
  wakeAttemptId?: string;
}

/** Callbacks a command handler uses to answer the server. */
export interface CommandReply {
  /** Sends `command.ack` (the id is persisted). */
  ack: () => void;
  /** Sends `command.reject` with a reason. */
  reject: (message: string) => void;
}

/** A permission request waiting for the user. */
interface PendingPermission {
  options: PermissionOption[];
  settle: (
    decision: 'allow' | 'deny',
    optionId: string | null,
    source: 'user' | 'cancelled',
  ) => void;
}

/** The turn being run. */
interface ActiveTurn {
  turnId: string;
  controller: AbortController;
  permissions: Map<string, PendingPermission>;
  toolKinds: Map<string, ToolKind>;
  redaction: TurnTextRedaction;
  finished: boolean;
  /** Set when a fatal driver error stopped this turn: reported with stop reason `error`. */
  fatal?: boolean;
  /**
   * Whether the agent's own judgement decides in this turn (Claude Code's
   * auto mode behind `auto`): its permission requests go to the person,
   * never to the fixed rule.
   */
  agentDecides?: boolean;
  /**
   * While the agent confirms a change of approval mode during the turn: the
   * stricter of the old and new modes, which decides every request on the
   * runner's side until the agent confirmed.
   */
  switchingTo?: ApprovalMode;
}

/** Default of {@link SessionRuntimeDeps.approvalSwitchTimeoutMs}. */
export const APPROVAL_SWITCH_TIMEOUT_MS = 5000;

interface ActiveTask {
  canStop: boolean;
  stopping?: { end?: EventPayload<'task.ended'> };
}

/**
 * Everything the runner does for one session: workspace preparation, the
 * driver, the prompt queue, turns, permissions, cancel and detach, and
 * recovery after a runner restart.
 *
 * @remarks
 * Every event goes through the private `emit` method, which appends it to
 * the session's {@link SessionStore} (assigning `seq` and `ts`) before the
 * runner sends it. Turns run one at a time, in prompt order. Once halted
 * (runner stopping, session closed by the server) the runtime writes
 * nothing more.
 */
export class SessionRuntime {
  private readonly workerActivity = new WorkerActivity();
  private readonly recordingSpawns = new Map<string, Promise<boolean>>();
  private readonly tasks = new Map<string, ActiveTask>();
  private lastUsage: EventPayload<'usage.updated'> | null = null;
  private agent: AgentSession | null = null;
  private agentUsesGateway = false;
  private readonly driverReattach = new DriverReattach();
  private closingAgent: Promise<void> | null = null;
  private readonly agentDeadlines: AgentDeadlines;
  private approvalMode: ApprovalMode | undefined;
  private composerWrite: Promise<void> | null = null;
  private attemptedSettings: AgentSettings = { model: null, effort: null };
  /**
   * Settings the current driver instance last applied, null until it applied
   * any. A refused change goes back to them (see `applySettings`).
   */
  private appliedSettings: AgentSettings | null = null;
  /**
   * Serializes the writers of `pendingComposerEvent` (a configure command's
   * event and the runtime's own corrections), which share that one slot.
   */
  private composerSlot: Promise<void> = Promise.resolve();
  private modelReportsEnabled = false;
  private lastModelReport: AgentModelCatalog | null = null;
  /** Why no agent is running, reported when a prompt arrives anyway. */
  private agentFailure: string | null = null;
  /** Prompts announced with `user.message` and waiting for their turn. */
  private readonly queue: QueuedPrompt[] = [];
  private turn: ActiveTurn | null = null;
  private loop: Promise<void> | null = null;
  private halted = false;
  private quiescing = false;
  private reportedWake = false;
  private deferredStart = false;
  private liveRequests = 0;
  /** Set when an event or the state could not be persisted: the runtime then stops for good. */
  private storageError: string | null = null;
  /** Aborts workspace preparation and driver startup (detach, halt). */
  private readonly attachAbort = new AbortController();
  private handoffAdmission = new AbortController();
  /** Aborts Cleanup and cues when the runtime halts, including during detach. */
  private readonly haltAbort = new AbortController();
  private readonly scripts: SessionScripts;
  private projectEnvironment: ProjectEnvironment | null = null;
  /**
   * The agent credential, from just before Setup until the driver started
   * (or failed to): memory only. Fetched before Setup so its values are
   * registered for redaction before any sandbox output is captured.
   */
  private agentCredential: {
    variables: Readonly<Record<string, string>>;
    modelGateway: ModelGatewayGrant | null;
  } | null = null;
  private cue: { commandId: string; abort: AbortController; finished: Promise<unknown> } | null =
    null;
  private detaching: Promise<void> | null = null;
  private readonly filesAbort = new AbortController();
  /** Resolves once the attach procedure (or the driver restart) finished. */
  private readonly ready: Promise<void>;
  private markReady!: () => void;
  /** Answers git's credential helper; null without {@link SessionGitDeps}. */
  private readonly credentials = new Map<string, GitCredentialBroker>();
  /** Review turns: the checkout before one, `submit_review` during one. */
  private readonly reviews: ReviewTurns;
  /** Whether this driver process has received the prior conversation excerpt. */
  private contextDelivered = false;

  /** The clone of the session's repository, once the workspace is ready; null otherwise. */
  private gitDir: string | null = null;
  /** The push detection running, if any. */
  private pushCheck: Promise<void> | null = null;
  /** Set when a push detection was asked while one ran: it runs once more. */
  private pushCheckAgain = false;
  /** Pull requests the agent asked for and waits on, by request id. */
  private readonly pendingPullRequests = new Map<string, (outcome: PullRequestOutcome) => void>();

  /**
   * Creates a runtime; call {@link SessionRuntime.start} next.
   *
   * @param deps - Store, configuration, driver factory, logger and event callback.
   */
  constructor(private readonly deps: SessionRuntimeDeps) {
    this.agentDeadlines = deps.agentDeadlines ?? DEFAULT_AGENT_DEADLINES;
    this.ready = new Promise((resolve) => {
      this.markReady = resolve;
    });
    const { session } = deps.store.state;
    const payloadBudget = Math.min(
      deps.eventPayloadBytes ?? MAX_EVENT_PAYLOAD_CHARS,
      deps.store.maxLogBytes - EVENT_LINE_ENVELOPE_BYTES,
    );
    this.scripts = new SessionScripts({
      scripts: session.scripts,
      emit: (body) => this.emit(body),
      payloadBudget,
    });
    this.reviews = new ReviewTurns({
      emit: (body) => this.emit(body),
      gitDir: () => this.gitDir,
      repoUrl: () => session.repoUrl,
      hasBranch: () => session.branch !== undefined,
      submittedTurnIds: deps.store.recovered.reviewSubmittedTurnIds,
      // What can be delivered and what fits the event log, whichever is
      // smaller (the log line also holds seq, type and ts).
      payloadBudget,
      log: deps.log,
    });
  }

  private broker(repositoryId?: string, cli?: 'github' | 'gitlab'): GitCredentialBroker | null {
    const { git, log } = this.deps;
    const { session } = this.store.state;
    const repository =
      repositoryId === undefined
        ? session.repositories?.find(({ primary }) => primary)
        : session.repositories?.find(({ id }) => id === repositoryId);
    if (git === undefined || (repositoryId !== undefined && repository === undefined)) return null;
    const key = `${repository?.id ?? 'legacy'}:${cli ?? 'git'}`;
    const cached = this.credentials.get(key);
    if (cached !== undefined) return cached;
    const broker = new GitCredentialBroker({
      sessionId: this.sessionId,
      repoUrl: repository?.repoUrl ?? session.repoUrl,
      operation: () => (cli !== undefined || session.branch === undefined ? 'fetch' : 'push'),
      serverUrl: git.serverUrl,
      runnerToken: git.runnerToken,
      registerSecret: (value) => {
        secrets.add(value);
      },
      log,
      ...(repository === undefined ? {} : { repositoryId: repository.id }),
      ...(cli === undefined ? {} : { cli }),
      ...(git.fetch === undefined ? {} : { fetch: git.fetch }),
    });
    this.credentials.set(key, broker);
    return broker;
  }

  private clearCredentials(): void {
    for (const broker of this.credentials.values()) broker.clear();
    this.credentials.clear();
  }

  /** The session's buffer. */
  get store(): SessionStore {
    return this.deps.store;
  }

  /** Session id. */
  get sessionId(): string {
    return this.deps.store.sessionId;
  }

  /**
   * Returns what the session's browser needs from this runtime: a way to
   * write its `browser.*` events (redacted and ordered like every event), the
   * running turn, and whether the session may have a browser.
   *
   * @returns The port.
   */
  browserPort(): BrowserSessionPort {
    return {
      emit: (body) => this.emit(body),
      turnId: () => this.turn?.turnId ?? null,
      attached: () => this.store.state.attached && !this.store.state.detached && !this.halted,
    };
  }

  /**
   * Starts the session: after a runner restart, first closes what the
   * previous process left unfinished (browser, interrupted turn, unannounced
   * prompts, pending detach); then prepares the workspace and starts the driver (new
   * session) or restarts the driver (attached session), in the background.
   *
   * @param deferAgent - Wait for session-specific work before starting the driver.
   * @returns Resolves once recovery events are written; attach continues in the background.
   */
  async start(deferAgent = false): Promise<void> {
    const { state, recovered } = this.store;
    this.lastUsage = recovered.lastUsage;
    if (recovered.browserOpen && !state.detached) {
      await this.emit({ type: 'browser.closed', payload: { reason: 'crashed' } });
    }
    for (const taskId of recovered.openTaskIds) {
      await this.emit({
        type: 'task.ended',
        payload: { taskId, status: 'lost', exitCode: null, summary: null, commandId: null },
      });
    }
    if (recovered.lastModelReport !== null) {
      const { models, currentModelId } = recovered.lastModelReport;
      this.lastModelReport = { models, currentModelId };
    }
    const pending = state.pendingComposerEvent;
    if (pending !== undefined) {
      const written =
        pending.type === 'session.transferred'
          ? recovered.transferredCommandId === pending.payload.commandId
          : pending.type === 'session.handoff'
            ? recovered.handoffCommandId === pending.payload.commandId
            : pending.type === 'session.configured'
              ? recovered.configuredCommandIds.has(pending.payload.commandId)
              : pending.type === 'prompt.cancelled'
                ? recovered.cancelledPromptIds.has(pending.payload.commandId)
                : pending.type === 'prompt.edited' || pending.type === 'prompts.reordered'
                  ? recovered.queueMutationCommandIds.has(pending.payload.commandId)
                  : recovered.pullRequestCommandIds.has(pending.payload.commandId);
      if (!written) await this.emit(pending);
    }
    state.pendingComposerEvent = undefined;
    this.approvalMode = state.session.approvalMode;
    if (recovered.openTurn) {
      const { turnId, pendingRequestIds } = recovered.openTurn;
      for (const requestId of pendingRequestIds) {
        await this.emit({
          type: 'permission.resolved',
          payload: { turnId, requestId, decision: 'deny', optionId: null, source: 'cancelled' },
        });
      }
      await this.emit({
        type: 'agent.error',
        payload: { turnId, message: RESTARTED_DURING_TURN, code: 'runner_restarted', fatal: false },
      });
      await this.emit({
        type: 'turn.completed',
        payload: { turnId, stopReason: 'error', usage: null },
      });
    }

    await this.scripts.interrupt(recovered.scripts);
    if (state.detached) {
      if (!recovered.detachedEmitted) {
        await this.cancelDetachedPrompts();
        await this.emit({ type: 'session.detached', payload: { reason: state.detached.reason } });
      }
      this.markReady();
      return;
    }

    const notStarted = state.queuedPrompts.filter(
      (prompt) =>
        !recovered.startedTurnIds.has(turnIdFor(prompt.commandId)) &&
        !recovered.cancelledPromptIds.has(prompt.commandId),
    );
    if (notStarted.length !== state.queuedPrompts.length) {
      state.queuedPrompts = notStarted;
      await this.store.save().catch((error: unknown) => {
        this.failStorage(error);
      });
    }
    for (const prompt of notStarted) {
      if (!recovered.userMessageCommandIds.has(prompt.commandId)) {
        await this.emit({ type: 'user.message', payload: prompt });
      }
      this.queue.push(prompt);
    }
    if (this.halted) {
      this.markReady();
      return;
    }

    if (state.handoffPauseId !== undefined) {
      const attemptId = this.deps.wakeAttemptId;
      if (attemptId !== undefined) {
        await this.emit({ type: 'session.resume_result', payload: { attemptId, error: null } });
        this.reportedWake = true;
      }
      this.markReady();
      return;
    }
    this.deferredStart = true;
    if (!deferAgent || !state.attached || this.queue.length > 0) this.activate();
  }

  private cancelDeferredStart(): void {
    if (!this.deferredStart) return;
    this.deferredStart = false;
    this.markReady();
  }

  private activate(): void {
    if (!this.deferredStart) return;
    this.deferredStart = false;
    const preparing = this.prepareSession();
    void preparing
      .catch((error: unknown) => {
        this.agentFailure = errorMessage(error);
        this.deps.log.error('Session start failed', { error: this.agentFailure });
      })
      .finally(async () => {
        try {
          const attemptId = this.deps.wakeAttemptId;
          if (attemptId !== undefined && !this.halted) {
            await this.emit({
              type: 'session.resume_result',
              payload: {
                attemptId,
                error:
                  this.agent === null || this.agentFailure !== null
                    ? truncate(this.agentFailure ?? 'The driver did not resume')
                    : null,
              },
            });
            this.reportedWake = true;
          }
        } finally {
          this.markReady();
        }
      });
    this.kick();
  }

  /**
   * Keeps a workspace or browser request active until its reply is ready.
   *
   * @returns A release callback, or null once the driver is quiescing.
   */
  beginLiveRequest(): (() => void) | null {
    if (this.quiescing || this.halted || this.store.state.handoffPauseId !== undefined) return null;
    this.activate();
    this.liveRequests++;
    return () => {
      this.liveRequests--;
    };
  }

  /**
   * Checks whether this runtime can enter a sandbox sleep barrier.
   * @returns Whether it can quiesce immediately.
   */
  canSleep(): boolean {
    return (
      !this.quiescing &&
      !this.halted &&
      this.store.state.attached &&
      this.store.state.detached === null &&
      (this.agent !== null ||
        this.deferredStart ||
        this.store.state.handoffPauseId !== undefined) &&
      this.queue.length === 0 &&
      this.loop === null &&
      this.turn === null &&
      this.cue === null &&
      this.tasks.size === 0 &&
      this.liveRequests === 0 &&
      this.pendingPullRequests.size === 0 &&
      this.deps.browser?.isViewed() !== true
    );
  }

  /**
   * Quiesces a runtime after the runner has checked the whole sleep barrier.
   * @param commandId - Shared sleep command id, recorded with the final event.
   */
  async sleep(commandId: string): Promise<void> {
    this.quiescing = true;
    this.cancelDeferredStart();
    this.filesAbort.abort();
    await this.pushCheck;
    await this.deps.browser?.sessionClosing();
    await this.closeAgent();
    // The final event is appended and synced with the preceding events, in order.
    // The server can't remove compute until the event has committed there.
    if (!(await this.emit({ type: 'session.sleeping', payload: { commandId } }))) {
      throw new Error('Could not persist sandbox sleep confirmation');
    }
    this.halted = true;
    await this.recordCommand(commandId);
  }

  /**
   * Handles a command for this session that was not processed before:
   * persists its id (with the state change it implies), acks it, then acts.
   *
   * @param command - The command (never `session.attach`, handled by the runner).
   * @param reply - Ack and reject callbacks.
   * @returns Resolves once acked and the action started (turns run in the background).
   * @throws Error when the state cannot be persisted (the command is then not acked and will be resent).
   */
  async handleCommand(
    command: Exclude<RunnerCommand, { kind: 'session.attach' | 'sandbox.sleep' }>,
    reply: CommandReply,
  ): Promise<void> {
    const { state } = this.store;
    if (this.halted) return;
    if (command.kind === 'session.detach' || command.kind === 'session.handoff')
      this.cancelDeferredStart();
    else this.activate();
    switch (command.kind) {
      case 'session.handoff':
        await this.applyHandoff(command, reply);
        return;
      case 'session.transfer': {
        await this.ready;
        if (this.stopped()) {
          reply.reject('Session is detached');
          return;
        }
        // The current turn can be flushing its final events when the server
        // sends the transfer. No earlier prompt can still be queued.
        await this.loop;
        const { kind: _kind, sessionId: _sessionId, conversationContext, ...payload } = command;
        await this.closeAgent();
        this.clearCredentials();
        if (conversationContext !== undefined)
          state.session.conversationContext = conversationContext;
        else delete state.session.conversationContext;
        this.contextDelivered = false;
        await this.commitComposerEvent(
          command.commandId,
          { type: 'session.transferred', payload },
          reply,
        );
        this.agentFailure = null;
        const workdir = state.session.workdir ?? workspaceRoot(this.deps.dataDir);
        if ((await this.prepareAgentCredential()) && (await this.startAgent(workdir))) {
          await this.enableModelReports();
        }
        return;
      }
      case 'session.prompt': {
        if (state.detached || state.handoffPauseId !== undefined) {
          reply.reject(state.detached ? 'Session is detached' : 'Session handoff is pending');
          return;
        }
        const prompt = {
          commandId: command.commandId,
          text: command.text,
          ...(command.authorId === undefined ? {} : { authorId: command.authorId }),
          ...(command.attachments === undefined ? {} : { attachments: command.attachments }),
          ...(command.source === undefined ? {} : { source: command.source }),
        };
        state.queuedPrompts.push(prompt);
        await this.recordCommand(command.commandId);
        reply.ack();
        if (!(await this.emit({ type: 'user.message', payload: prompt }))) return;
        this.queue.push(prompt);
        this.kick();
        return;
      }
      case 'session.permission':
        await this.recordCommand(command.commandId);
        reply.ack();
        this.answerPermission(command.requestId, command.decision, command.optionId);
        return;
      case 'session.cancel':
        await this.recordCommand(command.commandId);
        reply.ack();
        this.cancelTurn();
        return;
      case 'session.stop_task':
        await this.stopTask(command, reply);
        return;
      case 'session.network_denied':
        // A notice: the egress proxy refused a connection of the sandbox.
        if (state.detached) {
          reply.reject('Session is detached');
          return;
        }
        await this.recordCommand(command.commandId);
        reply.ack();
        await this.emit({
          type: 'network.denied',
          payload: { host: command.host, port: command.port },
        });
        return;
      case 'session.link_pull_request':
      case 'session.fail_pull_request': {
        if (state.detached) {
          reply.reject('Session is detached');
          return;
        }
        const outcome: PullRequestOutcome =
          command.kind === 'session.link_pull_request'
            ? {
                kind: 'linked',
                payload: {
                  commandId: command.commandId,
                  requestId: command.requestId,
                  origin: command.origin,
                  number: command.number,
                  title: command.title,
                  draft: command.draft,
                  headRef: command.headRef,
                  baseRef: command.baseRef,
                },
                ...(command.url === undefined ? {} : { url: command.url }),
              }
            : {
                kind: 'failed',
                payload: {
                  commandId: command.commandId,
                  requestId: command.requestId,
                  code: command.code,
                  message: command.message,
                },
              };
        await this.commitComposerEvent(
          command.commandId,
          outcome.kind === 'linked'
            ? { type: 'pull_request.linked', payload: outcome.payload }
            : { type: 'pull_request.failed', payload: outcome.payload },
          reply,
        );
        // A link the user asked for (no request id) answers no waiting tool.
        if (outcome.payload.requestId !== null) {
          this.settlePullRequests(outcome, outcome.payload.requestId);
        }
        return;
      }
      case 'session.configure': {
        if (state.detached) {
          reply.reject('Session is detached');
          return;
        }
        this.composerWrite = this.configure(command, reply);
        try {
          await this.composerWrite;
        } finally {
          this.composerWrite = null;
        }
        return;
      }
      case 'session.cancel_prompt': {
        const index = this.queue.findIndex(
          (prompt) => prompt.commandId === command.promptCommandId,
        );
        if (state.detached || index === -1) {
          reply.reject('Prompt is not queued');
          return;
        }
        this.queue.splice(index, 1);
        state.queuedPrompts = state.queuedPrompts.filter(
          (prompt) => prompt.commandId !== command.promptCommandId,
        );
        await this.commitComposerEvent(
          command.commandId,
          {
            type: 'prompt.cancelled',
            payload: {
              commandId: command.promptCommandId,
              reason: 'user',
              ...(command.actorId === undefined ? {} : { actorId: command.actorId }),
            },
          },
          reply,
        );
        return;
      }
      case 'session.edit_prompt':
      case 'session.reorder_prompts':
        this.composerWrite = this.changePromptQueue(command, reply);
        try {
          await this.composerWrite;
        } finally {
          this.composerWrite = null;
        }
        return;
      case 'session.run_script':
        await this.startCue(command, reply);
        return;
      case 'session.stop_script': {
        const cue = this.cue;
        if (
          state.detached ||
          cue?.commandId !== command.scriptCommandId ||
          cue.abort.signal.aborted
        ) {
          reply.reject('Command cue is not running');
          return;
        }
        await this.recordCommand(command.commandId);
        cue.abort.abort();
        reply.ack();
        return;
      }
      case 'session.detach': {
        if (state.detached) {
          await this.recordCommand(command.commandId);
          reply.ack();
          return;
        }
        state.detached = { reason: command.reason };
        await this.recordCommand(command.commandId);
        reply.ack();
        this.detaching = this.detach(command.reason).catch((error: unknown) => {
          this.deps.log.error('Detach failed', { error: errorMessage(error) });
        });
        return;
      }
    }
  }

  /**
   * Records and starts a command cue once the agent has started.
   *
   * @param command - The command cue and its time limit.
   * @param reply - Acknowledgement and rejection callbacks.
   */
  private async startCue(
    command: Extract<RunnerCommand, { kind: 'session.run_script' }>,
    reply: CommandReply,
  ): Promise<void> {
    const workspace = this.scriptWorkspace();
    if (this.stopped() || !this.modelReportsEnabled || this.agent === null || workspace === null) {
      reply.reject('Session is not ready');
      return;
    }
    if (this.cue !== null) {
      reply.reject('A command cue is already running');
      return;
    }
    const abort = new AbortController();
    const run = await this.scripts.startCue(
      command,
      workspace,
      AbortSignal.any([abort.signal, this.haltAbort.signal]),
    );
    if (run === null) {
      reply.reject('Could not record the command cue start');
      return;
    }
    const finished = run.finished.finally(() => {
      this.cue = null;
    });
    this.cue = { commandId: command.commandId, abort, finished };
    // The start event itself records the cue id, even if a restart falls
    // between the event append and saving the processed command id.
    await this.recordCommand(command.commandId);
    reply.ack();
  }

  /**
   * Returns the workspace once both the checkout and the environment are ready.
   *
   * @returns Script context, or null until preparation completes.
   */
  private scriptWorkspace(): ScriptWorkspace | null {
    const { workdir, branch } = this.store.state.session;
    if (workdir === null || this.projectEnvironment === null) return null;
    return {
      workdir,
      branch,
      environment: { ...this.projectEnvironment.variables, ...this.toolEnvironment('after') },
    };
  }

  private toolEnvironment(placement: 'before' | 'after' = 'before'): Record<string, string> {
    return this.deps.git === undefined
      ? GIT_NO_PROMPT_ENV
      : agentToolEnvironment(
          this.deps.git.tools,
          this.sessionId,
          placement === 'after' ? this.projectEnvironment?.variables.PATH : undefined,
          placement,
        );
  }

  private loadProjectEnvironment(signal: AbortSignal): Promise<ProjectEnvironment | null> {
    const endpoint = this.deps.environmentEndpoint;
    return endpoint === undefined
      ? Promise.resolve({ variables: {}, mcpServers: [] })
      : fetchProjectEnvironment(
          endpoint,
          this.sessionId,
          signal,
          this.store.state.session.scripts === undefined,
        );
  }

  /** Fetches the project environment before preparing or restarting the agent. */
  private async prepareSession(): Promise<void> {
    const { state } = this.store;
    const signal = this.attachAbort.signal;
    if (this.stopped()) return;
    let failure = 'Could not fetch the project environment';
    try {
      this.projectEnvironment = await this.loadProjectEnvironment(signal);
    } catch (error) {
      if (!(
        error instanceof EnvironmentDeliveryError ||
        error instanceof ProjectEnvironmentPolicyRefusal
      )) {
        throw error;
      }
      this.projectEnvironment = null;
      failure = secrets.redact(error.message);
    }
    if (this.stopped()) return;
    if (this.projectEnvironment === null) {
      this.agentFailure = failure;
      await this.emit({
        type: 'agent.error',
        payload: {
          turnId: null,
          code: 'environment_unavailable',
          fatal: true,
          message: this.agentFailure,
        },
      });
      return;
    }
    if (state.attached) await this.restartAttached();
    else await this.runAttach();
  }

  /**
   * Runs Setup before starting the agent, preserving the failure for later prompts.
   *
   * @returns Whether Setup lets the agent start.
   */
  private async runSetup(): Promise<boolean> {
    if (this.store.state.session.recoveredWorkspace) return true;
    const workspace = this.scriptWorkspace();
    if (workspace === null) return false;
    const signal = this.attachAbort.signal;
    this.agentFailure = await this.scripts.setup(workspace, this.store.recovered.scripts, signal);
    return this.agentFailure === null && !signal.aborted;
  }

  /**
   * Stops a live task and records the result before acknowledging the command.
   * @param command - The requested stop.
   * @param reply - Acknowledgement and rejection callbacks.
   */
  private async stopTask(
    command: Extract<RunnerCommand, { kind: 'session.stop_task' }>,
    reply: CommandReply,
  ): Promise<void> {
    const { taskId, commandId } = command;
    const task = this.tasks.get(taskId);
    const agent = this.agent;
    if (
      this.store.state.detached ||
      !task?.canStop ||
      task.stopping !== undefined ||
      agent?.stopTask === undefined
    ) {
      reply.reject('Task is not running or cannot be stopped');
      return;
    }
    const stopping: NonNullable<ActiveTask['stopping']> = {};
    task.stopping = stopping;
    let stopped = false;
    try {
      await agent.stopTask(taskId);
      stopped = stopping.end === undefined || stopping.end.status === 'stopped';
    } catch {
      // The task may have ended naturally while the stop was in flight.
    }
    delete task.stopping;
    if (this.tasks.get(taskId) !== task) {
      reply.reject('Task is no longer running');
      return;
    }
    if (!stopped) {
      if (stopping.end !== undefined)
        this.onDriverSessionEvent({ type: 'task.ended', payload: stopping.end });
      reply.reject('Agent could not stop the task');
      return;
    }
    this.tasks.delete(taskId);
    const written = await this.emit({
      type: 'task.ended',
      payload: {
        taskId,
        status: 'stopped',
        exitCode: stopping.end?.exitCode ?? null,
        summary: stopping.end?.summary ?? null,
        commandId,
      },
    });
    if (!written) return;
    await this.recordCommand(commandId);
    reply.ack();
  }

  /**
   * Validates and records updates from the session or active turn.
   * @param event - An observation from the agent.
   */
  private onDriverSessionEvent(event: DriverSessionEvent): void {
    if (this.quiescing) return;
    if (this.halted) return;
    const body = this.boundedDriverEvent(event, this.turn?.turnId ?? null);
    if (body === null) return;
    switch (body.type) {
      case 'task.started': {
        const { taskId, canStop } = body.payload;
        if (this.tasks.has(taskId)) return;
        this.tasks.set(taskId, { canStop });
        break;
      }
      case 'task.updated':
        if (!this.tasks.has(body.payload.taskId)) return;
        break;
      case 'task.ended': {
        const task = this.tasks.get(body.payload.taskId);
        if (task === undefined) return;
        if (task.stopping !== undefined) {
          task.stopping.end ??= body.payload;
          return;
        }
        this.tasks.delete(body.payload.taskId);
        break;
      }
      case 'usage.updated':
        if (isDeepStrictEqual(this.lastUsage, body.payload)) return;
        this.lastUsage = body.payload;
        break;
      default:
        break;
    }
    void this.emit(body);
  }

  /**
   * Persists the requested settings and announces when they take effect.
   *
   * @param command - The requested settings update.
   * @param reply - Command acknowledgement callbacks.
   */
  private async configure(
    command: Extract<RunnerCommand, { kind: 'session.configure' }>,
    reply: CommandReply,
  ): Promise<void> {
    const { session } = this.store.state;
    if (command.model !== undefined) session.model = command.model;
    if (command.effort !== undefined) session.effort = command.effort;
    if (command.approvalMode !== undefined) session.approvalMode = command.approvalMode;
    if (command.agentOptions !== undefined) {
      const agentOptions = applyAgentOptionsPatch(session.agentOptions, command.agentOptions);
      if (Object.keys(agentOptions).length === 0) delete session.agentOptions;
      else session.agentOptions = agentOptions;
    }
    // A change during a turn reaches the agent first: the new mode is
    // recorded as applied only once the agent confirmed it.
    const active = this.turn;
    const agent = this.agent;
    if (
      command.approvalMode !== undefined &&
      active !== null &&
      !active.finished &&
      agent?.applyApprovalMode !== undefined
    ) {
      await this.switchApprovalMode(agent, active, command.approvalMode);
    }
    await this.commitComposerEvent(
      command.commandId,
      {
        type: 'session.configured',
        payload: {
          commandId: command.commandId,
          ...this.settings,
          approvalMode: session.approvalMode ?? LEGACY_APPROVAL_MODE,
        },
      },
      reply,
      () => {
        this.approvalMode = session.approvalMode;
      },
    );
  }

  /**
   * Changes the agent's approval mode during a turn, before the change is
   * recorded as applied.
   *
   * @remarks
   * Until the agent confirms, every request of the turn is decided on the
   * runner's side by the stricter of the old and new modes. When the agent
   * does not confirm within the switch timeout, the turn is stopped rather
   * than left running in the old mode under the new label; when it cannot
   * switch at all, the agent is stopped.
   *
   * @param agent - The running agent.
   * @param active - The running turn.
   * @param mode - The new approval mode.
   */
  private async switchApprovalMode(
    agent: AgentSession,
    active: ActiveTurn,
    mode: ApprovalMode,
  ): Promise<void> {
    active.switchingTo = clampApprovalMode(mode, this.approvalMode ?? LEGACY_APPROVAL_MODE);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(
        resolve,
        this.deps.approvalSwitchTimeoutMs ?? APPROVAL_SWITCH_TIMEOUT_MS,
        'timeout',
      );
    });
    try {
      const outcome = await Promise.race([
        this.applyApprovalMode(agent, active, mode).then(() => 'applied' as const),
        timedOut,
      ]);
      if (outcome === 'timeout' && !active.finished) {
        this.deps.log.warn('agent did not confirm a change of approval mode; turn stopped', {
          sessionId: this.deps.store.sessionId,
        });
        active.controller.abort();
      }
    } catch (error) {
      await this.failAgent(
        error instanceof FatalDriverError
          ? error
          : new FatalDriverError(errorMessage(error), 'permission_mode_unavailable'),
        active.turnId,
      );
    } finally {
      clearTimeout(timer);
      delete active.switchingTo;
    }
  }

  /**
   * Puts the agent in the permission mode of the session's approval mode
   * (`AgentSession.applyApprovalMode`) and records who decides in the turn.
   *
   * @param agent - The running agent.
   * @param active - The turn.
   * @param mode - The mode to apply; the session's by default.
   * @throws FatalDriverError from the driver when the agent cannot return to
   *   asking about every action.
   */
  private async applyApprovalMode(
    agent: AgentSession,
    active: ActiveTurn,
    mode: ApprovalMode = this.approvalMode ?? LEGACY_APPROVAL_MODE,
  ): Promise<void> {
    if (agent.applyApprovalMode === undefined) {
      active.agentDecides = false;
      return;
    }
    // Requests raised while the mode changes go to the person.
    active.agentDecides = true;
    const { decider, notice } = await agent.applyApprovalMode(mode);
    active.agentDecides = decider === 'agent';
    if (notice !== undefined) {
      await this.emit({
        type: 'agent.error',
        payload: {
          turnId: active.turnId,
          message: truncate(notice),
          code: 'approval_mode_fallback',
          fatal: false,
        },
      });
    }
  }

  /**
   * Applies a waiting prompt mutation and orders its event before the next turn.
   * @param command - The edit or complete reorder to apply.
   * @param reply - Acknowledges the change or reports a conflict.
   */
  private async changePromptQueue(
    command: Extract<RunnerCommand, { kind: 'session.edit_prompt' | 'session.reorder_prompts' }>,
    reply: CommandReply,
  ): Promise<void> {
    const { state } = this.store;
    const unavailable = state.detached !== null || state.handoffPauseId !== undefined;
    const { commandId, actorId } = command;
    if (command.kind === 'session.edit_prompt') {
      const { promptCommandId, text } = command;
      const index = this.queue.findIndex((prompt) => prompt.commandId === promptCommandId);
      const prompt = this.queue[index];
      if (unavailable || prompt === undefined) {
        reply.reject('prompt_already_started');
        return;
      }
      if (prompt.authorId !== actorId) {
        reply.reject('prompt_edit_forbidden');
        return;
      }
      const attachments = command.attachments ?? prompt.attachments ?? [];
      const edited = { ...prompt, text, attachments };
      this.queue[index] = edited;
      state.queuedPrompts = state.queuedPrompts.map((queued) =>
        queued.commandId === promptCommandId ? edited : queued,
      );
      await this.commitComposerEvent(
        commandId,
        {
          type: 'prompt.edited',
          payload: { commandId, actorId, promptCommandId, text, attachments },
        },
        reply,
      );
      return;
    }

    const { promptCommandIds } = command;
    const waiting = new Map(this.queue.map((prompt) => [prompt.commandId, prompt]));
    const ordered = promptCommandIds.flatMap((id) => waiting.get(id) ?? []);
    if (
      unavailable ||
      ordered.length !== waiting.size ||
      ordered.length !== promptCommandIds.length ||
      new Set(promptCommandIds).size !== ordered.length
    ) {
      reply.reject('queue_changed');
      return;
    }
    this.queue.splice(0, this.queue.length, ...ordered);
    // A turn can be writing its start event before removing its durable queue entry.
    state.queuedPrompts = [
      ...state.queuedPrompts.filter((prompt) => !waiting.has(prompt.commandId)),
      ...ordered,
    ];
    await this.commitComposerEvent(
      commandId,
      { type: 'prompts.reordered', payload: { commandId, actorId, promptCommandIds } },
      reply,
    );
  }

  /**
   * Writes the intent with the processed id, then emits the recoverable event.
   *
   * @param commandId - The id of the command that caused the event.
   * @param event - The event to append or replay after a crash.
   * @param reply - Command acknowledgement callbacks.
   * @param onApplied - Runs once the event is ordered before subsequent events.
   * @throws Error if the event could not be written. The command is then resent.
   */
  private commitComposerEvent(
    commandId: string,
    event: NonNullable<SessionStore['state']['pendingComposerEvent']>,
    reply: CommandReply,
    onApplied?: () => void,
  ): Promise<void> {
    return this.inComposerSlot(async () => {
      const { state } = this.store;
      state.pendingComposerEvent = event;
      await this.recordCommand(commandId);
      const written = this.emit(event);
      onApplied?.();
      if (!(await written)) throw new Error('Could not write the composer event');
      if (state.pendingComposerEvent === event) state.pendingComposerEvent = undefined;
      reply.ack();
    });
  }

  /**
   * Runs a write of `pendingComposerEvent` after the previous one settled.
   *
   * @param work - The write: set the slot, save, append, clear.
   * @returns What `work` returns; rejects when it does.
   */
  private inComposerSlot<T>(work: () => Promise<T>): Promise<T> {
    const run = this.composerSlot.then(work, work);
    this.composerSlot = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /**
   * Requested model, effort and agent options, with defaults compatible with
   * old state files. `agentOptions` is present only when an option is on, so
   * a session without any compares equal to one from an older runner.
   */
  private get settings(): AgentSettings {
    const { model, effort, agentOptions } = this.store.state.session;
    const options = normalizeAgentOptions(agentOptions);
    return {
      model: model ?? null,
      effort: effort ?? null,
      ...(Object.keys(options).length === 0 ? {} : { agentOptions: options }),
    };
  }

  /**
   * Persists a processed command id. A failure stops the runtime like any
   * other persistence failure (the runner reloads the session from disk, so
   * what was changed in memory for this command is dropped) and is rethrown:
   * the command is not acked, and the server resends it after the reload.
   *
   * @param commandId - Command id.
   * @throws Error when the state cannot be written.
   */
  private async recordCommand(commandId: string): Promise<void> {
    try {
      await this.store.recordCommand(commandId);
    } catch (error) {
      this.failStorage(error);
      throw error;
    }
  }

  /**
   * Stops this runtime on a storage failure detected outside it (for
   * example a failed rewind when the runner was welcomed), so that the
   * runner reloads the session like after any other storage failure.
   *
   * @param error - The failure.
   */
  reportStorageFailure(error: unknown): void {
    this.failStorage(error);
  }

  /**
   * True once a persistence failure stopped this runtime (see `failStorage`).
   *
   * @returns Whether the runtime stopped on a storage failure.
   */
  get storageFailed(): boolean {
    return this.storageError !== null;
  }

  /**
   * Stops everything without writing more events: aborts workspace
   * preparation, driver startup and the running turn, drops queued prompts from memory and
   * closes the driver. Used when the runner stops (an interrupted turn is
   * then closed by the next process) and when the server closed the session.
   *
   * @returns Resolves once the driver is closed.
   */
  async halt(): Promise<void> {
    this.cancelDeferredStart();
    this.halted = true;
    this.filesAbort.abort();
    this.queue.length = 0;
    this.attachAbort.abort();
    this.haltAbort.abort();
    this.turn?.controller.abort();
    this.settlePullRequests({ kind: 'stopped' });
    this.clearCredentials();
    await this.ready;
    await this.loop;
    await this.closeAgent();
    await this.deps.browser?.sessionClosing();
    await this.cue?.finished;
    await this.detaching;
    this.projectEnvironment = null;
    this.agentCredential = null;
  }

  /**
   * Prepares the workspace (cloning `repoUrl` if any), starts the driver and
   * emits `session.ready`.
   *
   * @returns Resolves once done; failures are reported as events.
   */
  private async runAttach(): Promise<void> {
    const { state } = this.store;
    const signal = this.attachAbort.signal;
    let workdir = state.session.workdir;
    if (workdir === null) {
      try {
        workdir = await this.prepareInSandbox(() => this.prepareWorkspace());
      } catch (error) {
        if (signal.aborted) return;
        this.agentFailure = truncate(secrets.redact(errorMessage(error)));
        await this.emit({
          type: 'agent.error',
          payload: {
            turnId: null,
            code: 'workspace_unavailable',
            message: this.agentFailure,
            fatal: true,
          },
        });
        return;
      }
      if (workdir === null || signal.aborted) return;
      // Setup may mutate the checkout. A restarted attach must reuse it.
      state.session.workdir = workdir;
      await this.store.save().catch((error: unknown) => {
        this.failStorage(error);
      });
    } else {
      const existing = workdir;
      await this.prepareInSandbox(() =>
        this.prepareWorkspaceGit(existing, !state.session.recoveredWorkspace),
      );
    }
    if (state.session.requireBranch === true && this.store.recovered.branchCreated === null) {
      this.agentFailure =
        'Could not check out the continuation branch. Push the source branch and try again.';
      await this.emit({
        type: 'agent.error',
        payload: {
          turnId: null,
          code: 'continuation_branch_failed',
          message: this.agentFailure,
          fatal: true,
        },
      });
      return;
    }
    if (
      (await this.prepareAgentCredential()) &&
      (await this.runSetup()) &&
      (await this.refreshGatewayCredential()) &&
      (await this.startAgent(workdir))
    ) {
      await this.recordWorkspace(workdir);
      await this.emit({
        type: 'session.ready',
        payload: { workdir, driver: state.session.driver, runnerVersion: RUNNER_VERSION },
      });
      await this.enableModelReports();
    }
    // Unused when Setup failed: never kept past the attempt.
    this.agentCredential = null;
    if (this.halted) return;
    state.attached = true;
    await this.store.save().catch((error: unknown) => {
      this.failStorage(error);
    });
  }

  /**
   * Clones the repository and prepares its session branch.
   *
   * @returns The prepared workspace path, or null when the clone failed.
   */
  private async prepareWorkspace(): Promise<string | null> {
    this.attachAbort.signal.throwIfAborted();
    const { state } = this.store;
    const signal = this.attachAbort.signal;
    const root = workspaceRoot(this.deps.dataDir);
    await mkdir(root, { recursive: true });
    const { repoUrl, repositories, sharedWorkspace } = state.session;
    if (repoUrl === null) {
      await this.emit({
        type: 'workspace.ready',
        payload: { path: root, repoUrl: null, commit: null },
      });
      return root;
    }
    const multiple = (repositories?.length ?? 0) > 1;
    const checkouts =
      multiple && repositories !== undefined
        ? [...repositories].sort((a, b) => Number(b.primary) - Number(a.primary))
        : [repositories?.find(({ primary }) => primary)];
    const parent = sharedWorkspace ? join(root, '.sessions', this.sessionId) : root;
    const workdir = multiple || sharedWorkspace ? parent : join(root, repoDirName(repoUrl));
    let primaryCommit: string | null = null;
    for (const checkout of checkouts) {
      const url = checkout?.repoUrl ?? repoUrl;
      const folder = multiple && checkout !== undefined ? checkout.folderName : repoDirName(url);
      const target = multiple ? join(parent, folder) : workdir;
      const helper = this.helperCommand(checkout?.id);
      const defaultBranch =
        checkout?.defaultBranchAuto === false ? checkout.defaultBranch : undefined;
      await this.emit({ type: 'workspace.cloning', payload: { repoUrl: url } });
      try {
        const commit = sharedWorkspace
          ? await prepareLinkedWorkspace(
              join(root, folder),
              target,
              this.sessionId,
              signal,
              defaultBranch,
              // After a reset the first session to prepare clones the checkout.
              {
                repoUrl: url,
                config:
                  helper !== null && usesCredentialHelper(url)
                    ? credentialHelperConfig(url, helper)
                    : [],
                retry: { log: this.deps.log },
              },
            )
          : await cloneRepository(
              url,
              target,
              signal,
              helper !== null && usesCredentialHelper(url)
                ? credentialHelperConfig(url, helper)
                : [],
              defaultBranch,
              { log: this.deps.log },
            );
        if (checkout === undefined || checkout.primary) primaryCommit = commit;
      } catch (error) {
        if (signal.aborted) return null;
        this.agentFailure = truncate(
          cloneFailureMessage(url, error, this.broker(checkout?.id)?.denialReason),
        );
        this.deps.log.warn('Clone failed', { error: this.agentFailure });
        await this.emit({
          type: 'agent.error',
          payload: {
            turnId: null,
            message: this.agentFailure,
            code: 'clone_failed',
            fatal: true,
          },
        });
        return null;
      }
    }
    await this.emit({
      type: 'workspace.ready',
      payload: { path: workdir, repoUrl, commit: primaryCommit },
    });
    await this.prepareWorkspaceGit(workdir, true);
    return workdir;
  }

  private helperCommand(repositoryId?: string): string | null {
    const { git } = this.deps;
    return git === undefined
      ? null
      : credentialHelperCommand(git.tools, this.sessionId, repositoryId);
  }

  private async prepareWorkspaceGit(workdir: string, checkoutBranch: boolean): Promise<void> {
    const { session } = this.store.state;
    const primary = session.repositories?.find((repository) => repository.primary);
    if (session.repositories === undefined || session.repositories.length < 2) {
      await this.prepareGit(workdir, { checkoutBranch }, primary);
      return;
    }
    for (const repository of session.repositories) {
      const directory = join(workdir, repository.folderName);
      if (repository.primary) {
        await this.prepareGit(directory, { checkoutBranch }, repository);
        continue;
      }
      const signal = this.attachAbort.signal;
      try {
        await configureRepository(directory, {
          repoUrl: repository.repoUrl,
          repositoryId: repository.id,
          helperCommand: this.helperCommand(repository.id),
          signal,
        });
      } catch (error) {
        if (signal.aborted) return;
        await this.reportGitFailure(
          'git_setup_failed',
          `Could not configure git in ${repository.folderName}`,
          error,
        );
        continue;
      }
      const { branch } = session;
      if (branch === undefined) continue;
      try {
        if (
          session.workdir !== null &&
          ((await currentBranch(directory, signal)) === branch ||
            (await commitOf(directory, `refs/heads/${branch}`, signal)) !== null)
        )
          continue;
        const defaultBranch = repository.defaultBranchAuto ? null : repository.defaultBranch;
        await checkoutSessionBranch(directory, {
          branch,
          baseBranch:
            session.requireBranch === true ? (session.baseBranch ?? defaultBranch) : defaultBranch,
          ...(session.requireBranch === true
            ? { requireNewBranch: true, fallbackBaseBranch: defaultBranch }
            : {}),
          signal,
        });
      } catch (error) {
        if (signal.aborted) return;
        await this.reportGitFailure(
          'branch_failed',
          `Could not check out ${branch} in ${repository.folderName}`,
          error,
        );
      }
    }
  }

  /**
   * Restarts an attached session after a runner restart: applies the git
   * configuration again (the tools' paths may have changed with the
   * runner), sets the session's branch up if that failed before (no
   * `branch.created` yet), looks for a push the interrupted turn did not
   * report, and restarts the driver. A branch already set up is not checked
   * out again: the agent may have switched on purpose.
   *
   * @returns Resolves once the driver started or failed.
   */
  private async restartAttached(): Promise<void> {
    const { session } = this.store.state;
    const workdir = (session.workdir ??= workspaceRoot(this.deps.dataDir));
    await this.prepareInSandbox(() =>
      this.prepareWorkspaceGit(workdir, !session.recoveredWorkspace),
    );
    void this.checkPush();
    if (
      (await this.prepareAgentCredential()) &&
      (await this.runSetup()) &&
      (await this.refreshGatewayCredential()) &&
      (await this.startAgent(workdir))
    ) {
      await this.recordWorkspace(workdir);
      await this.enableModelReports();
    }
    this.agentCredential = null;
  }

  private prepareInSandbox<T>(prepare: () => Promise<T>): Promise<T> {
    return this.deps.serializeWorkspace?.(prepare) ?? prepare();
  }

  private async recordWorkspace(workdir: string): Promise<void> {
    await rememberWorkspace(this.deps.dataDir, this.sessionId, workdir).catch((error: unknown) => {
      this.deps.log.warn('Could not record prepared workspace', { error: errorMessage(error) });
    });
  }

  /**
   * Sets git up in the session's clone: the credential helper and the
   * default identity, then the session's branch unless `branch.created` was
   * already written, reported once with `branch.created`. A branch taken
   * from the remote gives push detection its baseline (`pushBaseline`,
   * saved before the event). A failure is a non-fatal `agent.error`: the
   * agent still works in the clone, and the next restart tries again.
   *
   * @param workdir - The agent's working directory.
   * @param options - Whether to check out the session's branch.
   * @param primary - Snapshot entry of the primary checkout, when available.
   */
  private async prepareGit(
    workdir: string,
    options: { checkoutBranch: boolean },
    primary?: ProjectRepository,
  ): Promise<void> {
    const { session } = this.store.state;
    const { recovered } = this.store;
    const signal = this.attachAbort.signal;
    if (session.repoUrl === null || workdir === workspaceRoot(this.deps.dataDir)) return;
    this.gitDir = workdir;
    try {
      await configureRepository(workdir, {
        repoUrl: session.repoUrl,
        helperCommand: this.helperCommand(primary?.id),
        ...(primary === undefined ? {} : { repositoryId: primary.id }),
        signal,
      });
    } catch (error) {
      if (signal.aborted) return;
      await this.reportGitFailure('git_setup_failed', 'Could not configure git', error);
    }
    const branch = session.branch;
    if (!options.checkoutBranch || branch === undefined || recovered.branchCreated !== null) {
      return;
    }
    try {
      const { state } = this.store;
      const checkedOut = await checkoutSessionBranch(workdir, {
        branch,
        baseBranch: session.baseBranch ?? null,
        remoteBaseline: state.pushBaseline ?? null,
        requireNewBranch: session.requireBranch === true,
        // The remote already had the branch: that head is not a push of this
        // session. Saved before the local branch exists, so a retry after a
        // crash in between keeps it.
        onRemoteHead: async (head) => {
          state.pushBaseline = head;
          try {
            await this.store.save();
          } catch (error) {
            this.failStorage(error);
            throw error;
          }
        },
        signal,
      });
      await this.emit({
        type: 'branch.created',
        payload: parseEventPayload('branch.created', {
          branch: checkedOut.branch,
          baseBranch: checkedOut.baseBranch,
          baseCommit: checkedOut.baseCommit,
        }),
      });
    } catch (error) {
      if (signal.aborted) return;
      await this.reportGitFailure('branch_failed', `Could not check out ${branch}`, error);
    }
  }

  /**
   * Records a git failure of the runner as a non-fatal `agent.error`.
   *
   * @param code - Error code.
   * @param what - What failed.
   * @param error - The failure.
   */
  private async reportGitFailure(code: string, what: string, error: unknown): Promise<void> {
    this.deps.log.warn(what, { error: errorMessage(error) });
    await this.emit({
      type: 'agent.error',
      payload: {
        turnId: null,
        message: truncate(`${what}: ${errorMessage(error)}`),
        code,
        fatal: false,
      },
    });
  }

  /**
   * Looks for a push of the session's branch and reports it
   * (`branch.pushed`). Calls made while a detection runs share it and make
   * it run once more, so a push is never missed nor reported twice.
   *
   * @returns Resolves once the detection (and any it absorbed) finished.
   */
  private checkPush(): Promise<void> {
    if (this.pushCheck !== null) {
      this.pushCheckAgain = true;
      return this.pushCheck;
    }
    this.pushCheckAgain = false;
    this.pushCheck = (async () => {
      do await this.detectPush();
      while (this.consumeRecheck());
    })().finally(() => {
      this.pushCheck = null;
    });
    return this.pushCheck;
  }

  /**
   * Tells whether a push detection was asked while one ran, and clears the request.
   *
   * @returns True when the detection must run once more.
   */
  private consumeRecheck(): boolean {
    const again = this.pushCheckAgain && !this.stopped();
    this.pushCheckAgain = false;
    return again;
  }

  /**
   * Tells whether the runtime stopped (halted, detached or on a storage
   * failure); read after every wait, since it changes meanwhile.
   *
   * @returns True once nothing more is done for the session.
   */
  private stopped(): boolean {
    return this.halted || this.store.state.detached !== null;
  }

  /**
   * Saves one workspace file and records the server's artifact reference.
   *
   * @param uploads - Runner-wide upload service.
   * @param path - Absolute path supplied by the tool.
   * @param signal - Aborted when the caller disconnects.
   * @returns The tool's exit code and output.
   */
  async saveArtifact(
    uploads: ArtifactUploads,
    path: string,
    signal: AbortSignal,
  ): Promise<ToolResponse> {
    const workdir = this.store.state.session.workdir;
    if (this.stopped() || workdir === null) {
      return {
        exitCode: 1,
        stdout: '',
        stderr: 'Open an active session with a ready workspace before saving an artifact.\n',
      };
    }
    const turnId = this.turn?.turnId ?? null;
    return uploads.save(
      this.sessionId,
      workdir,
      path,
      AbortSignal.any([signal, this.attachAbort.signal]),
      async (artifact) =>
        !this.stopped() &&
        this.emit({ type: 'artifact.created', payload: { artifact, turnId, toolCallId: null } }),
    );
  }

  /** One push detection, bounded by {@link PUSH_DETECTION_TIMEOUT_MS}; failures are logged. */
  private async detectPush(): Promise<void> {
    const dir = this.gitDir;
    const branch = this.store.state.session.branch;
    const { recovered } = this.store;
    const created = recovered.branchCreated;
    if (dir === null || branch === undefined || created === null || this.halted) return;
    const signal = AbortSignal.any([
      this.attachAbort.signal,
      AbortSignal.timeout(PUSH_DETECTION_TIMEOUT_MS),
    ]);
    try {
      const head = await remoteBranchHead(dir, branch, signal);
      const previousCommit = recovered.lastPushedHead ?? this.store.state.pushBaseline ?? null;
      if (head === null || head === previousCommit) return;
      const push = await describePush(
        dir,
        branch,
        head,
        { previousCommit, baseCommit: created.baseCommit },
        signal,
      );
      if (this.stopped()) return;
      await this.emit({ type: 'branch.pushed', payload: parseEventPayload('branch.pushed', push) });
    } catch (error) {
      if (!this.stopped()) {
        this.deps.log.warn('Push detection failed', { error: secrets.redact(errorMessage(error)) });
      }
    }
  }

  /**
   * The `submit_review` command of this session's agent (see {@link ReviewTurns.submit}).
   *
   * @param document - The review, a JSON document as the agent wrote it.
   * @returns What the command prints, and its exit code.
   */
  async submitReview(document: string): Promise<ToolResponse> {
    if (this.stopped()) return { exitCode: 1, stdout: '', stderr: 'The session is not running.\n' };
    return this.reviews.submit(document);
  }

  /**
   * Answers one call of git's credential helper for this session.
   *
   * @param action - `get`, `store` or `erase`.
   * @param input - What git wrote to the helper.
   * @param repositoryId - Checkout id from the session snapshot, when present.
   * @param cli - Provider CLI requesting read-only API access.
   * @returns What the helper prints; nothing once the session stopped.
   */
  async gitCredential(
    action: GitCredentialAction,
    input: string,
    repositoryId?: string,
    cli?: 'github' | 'gitlab',
  ): Promise<ToolResponse> {
    const none: ToolResponse = { exitCode: 0, stdout: '', stderr: '' };
    if (this.credentialHelperPaused() || (cli !== undefined && action !== 'get')) return none;
    const broker = this.broker(repositoryId, cli);
    const stdout = (await broker?.answer(action, input)) ?? '';
    // The session may have stopped while the server answered.
    if (this.credentialHelperPaused()) return none;
    // A provider CLI says why it has no credential: the server's code only.
    const code = cli !== undefined && stdout === '' ? broker?.refusalCode : undefined;
    return code === undefined
      ? { ...none, stdout }
      : { ...none, stderr: cliCredentialRefusal(code, broker?.denialReason) };
  }

  private credentialHelperPaused(): boolean {
    return this.stopped() || this.store.state.handoffPauseId !== undefined;
  }

  /**
   * The agent's pull request tool: checks the request, reports a push the
   * runner has not seen yet, writes `pull_request.requested` and waits for
   * the server's answer (a `session.link_pull_request` or
   * `session.fail_pull_request` command), at most
   * `PULL_REQUEST_REQUEST_TIMEOUT_MS` from the moment the request is
   * recorded. The push check before it is bounded by
   * {@link PUSH_DETECTION_TIMEOUT_MS} (a slower one reports its push later).
   * A later answer is still written.
   *
   * @param request - Title, description and draft flag, as the agent gave them.
   * @param onRecorded - Called once the request is on disk: the answer window starts.
   * @returns What the tool prints, and its exit code.
   */
  async requestPullRequest(
    request: { title: string; body: string; draft: boolean },
    onRecorded?: () => void,
  ): Promise<ToolResponse> {
    const fail = (exitCode: number, message: string): ToolResponse => ({
      exitCode,
      stdout: '',
      stderr: `${message}\n`,
    });
    const { state } = this.store;
    if (this.halted || state.detached) return fail(1, 'The session is not running.');
    if (state.session.branch === undefined) {
      return fail(
        1,
        'This session has no branch of its own: only a worker session of a project asks for a pull request.',
      );
    }
    const title = request.title.trim();
    if (title === '' || title.length > MAX_PULL_REQUEST_TITLE_LENGTH) {
      return fail(
        TOOL_EXIT_USAGE,
        `The title must have 1 to ${String(MAX_PULL_REQUEST_TITLE_LENGTH)} characters.`,
      );
    }
    if (request.body.length > MAX_PULL_REQUEST_BODY_LENGTH) {
      return fail(
        TOOL_EXIT_USAGE,
        `The description must have at most ${String(MAX_PULL_REQUEST_BODY_LENGTH)} characters.`,
      );
    }
    // The server opens the pull request from what was pushed: report a push
    // first, within a bound the tool's record wait covers.
    let pushTimer: NodeJS.Timeout | undefined;
    await Promise.race([
      this.checkPush(),
      new Promise<void>((resolve) => {
        pushTimer = setTimeout(resolve, PUSH_DETECTION_TIMEOUT_MS);
      }),
    ]);
    clearTimeout(pushTimer);
    if (this.stopped()) return fail(1, 'The session is not running.');
    const requestId = randomUUID();
    const answer = new Promise<PullRequestOutcome>((resolve) => {
      this.pendingPullRequests.set(requestId, resolve);
    });
    const written = await this.emit({
      type: 'pull_request.requested',
      payload: parseEventPayload('pull_request.requested', {
        requestId,
        turnId: this.turn?.turnId ?? null,
        toolCallId: null,
        title,
        body: request.body,
        draft: request.draft,
      }),
    });
    if (!written) {
      this.pendingPullRequests.delete(requestId);
      return fail(1, 'The request could not be recorded.');
    }
    onRecorded?.();
    const timeoutMs = this.deps.git?.pullRequestTimeoutMs ?? PULL_REQUEST_REQUEST_TIMEOUT_MS;
    let timer: NodeJS.Timeout | undefined;
    const outcome = await Promise.race([
      answer,
      new Promise<null>((resolve) => {
        timer = setTimeout(resolve, timeoutMs, null);
      }),
    ]);
    clearTimeout(timer);
    this.pendingPullRequests.delete(requestId);
    if (outcome === null) {
      return fail(
        TOOL_EXIT_PENDING,
        `No answer from the server within ${String(Math.round(timeoutMs / 1000))} s. ` +
          'The request stays open: its outcome will appear in the session.',
      );
    }
    switch (outcome.kind) {
      case 'stopped':
        return fail(1, 'The session stopped before the server answered.');
      case 'failed':
        return fail(
          1,
          `The pull request was not opened (${outcome.payload.code}): ${outcome.payload.message}`,
        );
      case 'linked': {
        const { number, draft, origin, headRef, baseRef } = outcome.payload;
        const { url } = outcome;
        const what = origin === 'detected' ? 'was already open and is linked' : 'is open';
        return {
          exitCode: 0,
          stdout:
            `Pull request #${String(number)}${draft ? ' (draft)' : ''} ${what}: ` +
            `${outcome.payload.title}\n${headRef} → ${baseRef}\n${url === undefined ? '' : `${url}\n`}`,
          stderr: '',
        };
      }
    }
  }

  /**
   * Gives every pull request request still waiting its answer.
   *
   * @param outcome - The answer.
   * @param requestId - Only this request; every one when undefined.
   */
  private settlePullRequests(outcome: PullRequestOutcome, requestId?: string | null): void {
    for (const [id, resolve] of this.pendingPullRequests) {
      if (requestId !== undefined && id !== requestId) continue;
      this.pendingPullRequests.delete(id);
      resolve(outcome);
    }
  }

  /**
   * Starts the session's driver.
   *
   * @param workdir - Agent working directory.
   * @returns True when the driver runs; false after reporting a fatal `agent.error`.
   */
  private async startAgent(workdir: string): Promise<boolean> {
    const { state } = this.store;
    const { session } = state;
    const shutdown = this.attachAbort.signal;
    const deadline = new AbortController();
    const startupSignal = AbortSignal.any([shutdown, deadline.signal]);
    const timer = setTimeout(() => {
      deadline.abort(new Error('Agent startup timed out'));
    }, this.agentDeadlines.agentStartupTimeoutMs);
    try {
      await this.driverReattach.beforeStart(this.deps.driverOptions.agentHome);
      startupSignal.throwIfAborted();
      const driver = this.deps.driverFactory(session.driver, this.deps.driverOptions);
      // The driver puts it in the agent process's environment; nothing else gets it.
      const credential = this.agentCredential?.variables ?? {};
      const gateway = this.agentCredential?.modelGateway ?? null;
      const endpoint = this.deps.environmentEndpoint;
      this.agentCredential = null;
      const modelGateway =
        gateway === null || endpoint === undefined
          ? undefined
          : { api: gateway.api, baseUrl: modelGatewayBaseUrl(endpoint.serverUrl, gateway.api) };
      const unavailableMcp: string[] = [];
      const projectEnvironment = this.projectEnvironment;
      const resumed = state.driverConversationId !== undefined;
      const home = join(this.store.dir, 'home');
      const instructions = agentInstructionsMarkdown(
        session.role ?? 'worker',
        session.agentInstructions ?? '',
        this.deps.workerToolAvailable === true,
        session.agentMerges,
      );
      await writeAgentInstructions(home, instructions, join(this.store.dir, 'claude'));
      startupSignal.throwIfAborted();
      const agent = await driver.startSession({
        sessionId: this.sessionId,
        workdir,
        conversation: {
          id: state.driverConversationId,
          directory: this.store.dir,
          saveId: async (id) => {
            state.driverConversationId = id;
            await this.store.save();
          },
        },
        credential,
        ...(modelGateway === undefined ? {} : { modelGateway }),
        ...(projectEnvironment === null || projectEnvironment.mcpServers.length === 0
          ? {}
          : {
              mcp: {
                servers: projectEnvironment.mcpServers,
                variables: projectEnvironment.variables,
                directHosts:
                  process.env.ORCH_RESTRICTED_EGRESS !== '1'
                    ? []
                    : (process.env.NO_PROXY ?? '')
                        .toLowerCase()
                        .split(',')
                        .map((host) => host.trim().replace(/\.$/, ''))
                        .filter(Boolean),
                unavailable: (name: string, reason: string) => {
                  unavailableMcp.push(`MCP server ${name} skipped because ${reason}`);
                },
              },
            }),
        browserInstructions: this.deps.browser?.toolInstructions,
        resourceInstructions: this.deps.resourceInstructions,
        instructions: { home, markdown: instructions },
        env: {
          ...this.projectEnvironment?.variables,
          ...this.toolEnvironment(),
        },
        settings: this.settings,
        approvalMode: this.approvalMode ?? LEGACY_APPROVAL_MODE,
        onModelsChanged: () => {
          if (this.modelReportsEnabled) void this.reportModels();
        },
        onAgentOptionsRefused: (names) => {
          void this.dropRefusedOptions(names);
        },
        emit: (event) => {
          this.onDriverSessionEvent(event);
        },
        log: this.deps.log.child({ driver: session.driver }),
        startupSignal,
        agentStopGraceMs: this.agentDeadlines.agentStopGraceMs,
        onFatal: (error) => {
          void this.failAgent(error, this.turn?.turnId ?? null);
        },
      });
      this.contextDelivered ||= resumed;
      this.agent = agent;
      this.agentUsesGateway = modelGateway !== undefined;
      startupSignal.throwIfAborted();
      for (const message of unavailableMcp) {
        await this.emit({
          type: 'agent.error',
          payload: { turnId: null, fatal: false, code: 'mcp_configuration', message },
        });
      }
      // The driver can have finished opening its process while its settings
      // request is still blocked. Keep that request within the startup budget.
      let rejectOnAbort!: (error: Error) => void;
      const interrupted = new Promise<never>((_resolve, reject) => {
        rejectOnAbort = reject;
      });
      using _startupAbort = addAbortListener(startupSignal, () => {
        rejectOnAbort(new Error(errorMessage(startupSignal.reason)));
      });
      // A new driver instance has none of the previous one's selection.
      this.attemptedSettings = { model: null, effort: null };
      this.appliedSettings = null;
      const active = await Promise.race([
        this.applySettings(agent, this.settings, null, startupSignal),
        interrupted,
      ]);
      if (!active) return false;
      startupSignal.throwIfAborted();
      this.driverReattach.started();
      this.deps.log.info('Agent driver started', { driver: session.driver, workdir });
      return true;
    } catch (error) {
      await this.closeAgent();
      if (shutdown.aborted) return false;
      this.agentFailure = errorMessage(error);
      this.deps.log.error('Agent driver failed to start', {
        driver: session.driver,
        error: this.agentFailure,
      });
      await this.emit({
        type: 'agent.error',
        payload: {
          turnId: null,
          message: truncate(this.agentFailure),
          code:
            error instanceof DriverUnavailableError
              ? 'driver_unavailable'
              : error instanceof FatalDriverError
                ? error.code
                : 'driver_start_failed',
          fatal: true,
        },
      });
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Asks again, after Setup, for a model gateway credential.
   *
   * @remarks
   * The credential is fetched before Setup so its values are redacted from
   * Setup's output; a gateway token can then go idle while Setup runs (its
   * idle timeout can be a minute), so the driver gets a fresh one. The
   * server's new token revokes the first. Any other credential is kept.
   *
   * @returns True when the agent may start; false after reporting a fatal
   *   `agent.error`, or when the session is shutting down.
   */
  private async refreshGatewayCredential(): Promise<boolean> {
    if ((this.agentCredential?.modelGateway ?? null) === null) return true;
    return this.prepareAgentCredential();
  }

  /**
   * Asks the server for the agent credential of the coming agent start,
   * before Setup runs.
   *
   * @remarks
   * Bounded by the agent's startup deadline. The answer stays in memory
   * ({@link SessionRuntime.agentCredential}) until the driver starts. No
   * credential without an endpoint (tests).
   *
   * @returns True when the agent may start; false after reporting a fatal
   *   `agent.error`, or when the session is shutting down.
   */
  private async prepareAgentCredential(): Promise<boolean> {
    this.agentCredential = null;
    const endpoint = this.deps.environmentEndpoint;
    if (endpoint === undefined) {
      this.agentCredential = { variables: {}, modelGateway: null };
      return true;
    }
    const shutdown = this.attachAbort.signal;
    const deadline = AbortSignal.timeout(this.agentDeadlines.agentStartupTimeoutMs);
    const outcome = await fetchAgentCredential(
      endpoint,
      this.sessionId,
      this.deps.agentCredentialKey ?? null,
      AbortSignal.any([shutdown, deadline]),
    );
    if (shutdown.aborted || this.stopped()) return false;
    if (outcome?.ok === true) {
      this.agentCredential = { variables: outcome.variables, modelGateway: outcome.modelGateway };
      return true;
    }
    const failure = outcome ?? {
      code: 'agent_credential_unavailable',
      message: 'No agent credential from the server before the agent startup deadline',
    };
    this.agentFailure = failure.message;
    this.deps.log.error('Agent credential unavailable', {
      driver: this.store.state.session.driver,
      code: failure.code,
      error: failure.message,
    });
    await this.emit({
      type: 'agent.error',
      payload: {
        turnId: null,
        message: truncate(failure.message),
        code: failure.code,
        fatal: true,
      },
    });
    return false;
  }

  /** Starts model reporting once the session is ready. */
  private async enableModelReports(): Promise<void> {
    this.modelReportsEnabled = true;
    await this.reportModels();
  }

  /** Publishes a new catalog or a change to the active model. */
  private async reportModels(): Promise<void> {
    if (this.agent === null) return;
    const reported = this.agent.modelCatalog?.();
    if (reported === null) return;
    const catalog = reported ?? { models: [], currentModelId: null };
    if (isDeepStrictEqual(catalog, this.lastModelReport)) return;
    this.lastModelReport = structuredClone(catalog);
    await this.emit({
      type: 'agent.models',
      payload: { driver: this.store.state.session.driver, ...catalog },
    });
  }

  /**
   * Applies a selection at the turn boundary, leaving the agent usable after a refusal.
   *
   * @param agent - The driver being configured.
   * @param settings - Requested model and effort.
   * @param turnId - Next turn, or null during attach.
   * @param signal - Signal of the startup or turn using this selection.
   * @returns Whether the driver is still running.
   */
  private async applySettings(
    agent: AgentSession,
    settings: AgentSettings,
    turnId: string | null,
    signal: AbortSignal,
  ): Promise<boolean> {
    signal.throwIfAborted();
    if (isDeepStrictEqual(settings, this.attemptedSettings)) {
      // A driver started on the defaults has applied them.
      if (turnId === null) this.appliedSettings ??= settings;
      return this.agent === agent;
    }
    try {
      if (agent.configure === undefined) throw new Error('The driver cannot change settings');
      // Options the driver cannot apply at all (for example those of the
      // driver before a handoff) are dropped with a notice, so the model and
      // effort still apply; the driver refuses those its model does not take.
      const problem = agentOptionsProblem(
        this.store.state.session.driver,
        undefined,
        settings.agentOptions,
      );
      if (problem !== null) {
        await this.emit({
          type: 'agent.error',
          payload: { turnId, message: truncate(problem), code: 'model_unavailable', fatal: false },
        });
      }
      const applicable = AGENT_DRIVER_OPTIONS[this.store.state.session.driver];
      const agentOptions = Object.fromEntries(
        Object.entries(settings.agentOptions ?? {}).filter(([name]) =>
          (applicable as readonly string[]).includes(name),
        ),
      );
      const { agentOptions: _requested, ...selection } = settings;
      let effective: AgentSettings =
        Object.keys(agentOptions).length === 0 ? selection : { ...selection, agentOptions };
      // An option the started agent does not take is dropped, with a notice
      // naming it, and the rest of the selection still applies: the model and
      // the effort of a new session, or of a model change, are not lost to it.
      let refused = false;
      for (;;) {
        try {
          await agent.configure(effective);
          break;
        } catch (error) {
          if (this.agent !== agent) return false;
          const without =
            error instanceof AgentOptionsRefusedError
              ? withoutAgentOptions(effective, error.names)
              : null;
          if (without === null) throw error;
          signal.throwIfAborted();
          await this.emit({
            type: 'agent.error',
            payload: {
              turnId,
              message: truncate(errorMessage(error)),
              code: 'agent_option_refused',
              fatal: false,
            },
          });
          effective = without;
          refused = true;
        }
      }
      this.appliedSettings = effective;
      // Publish what applies after a refusal, unless a newer command changed
      // the settings meanwhile: it stays, and the next turn applies it.
      if (refused && this.agent === agent && isDeepStrictEqual(this.settings, settings)) {
        await this.revertSettings(effective);
        this.attemptedSettings = effective;
        if (this.modelReportsEnabled) await this.reportModels();
        return this.agent === agent;
      }
    } catch (error) {
      if (this.agent !== agent) return false;
      if (error instanceof FatalDriverError) throw error;
      signal.throwIfAborted();
      await this.emit({
        type: 'agent.error',
        payload: {
          turnId,
          message: truncate(errorMessage(error)),
          code: 'model_unavailable',
          fatal: false,
        },
      });
      // The driver kept its previous selection: record and publish it, so
      // the session (and a later recovery) does not show the refused one.
      // Unless a newer command changed the settings meanwhile: it stays, and
      // the next turn applies it.
      if (this.agent === agent && this.appliedSettings !== null) {
        if (isDeepStrictEqual(this.settings, settings)) {
          await this.revertSettings(this.appliedSettings);
        }
        this.attemptedSettings = this.appliedSettings;
        if (this.modelReportsEnabled) await this.reportModels();
        return this.agent === agent;
      }
    }
    if (this.agent !== agent) return false;
    this.attemptedSettings = settings;
    if (this.modelReportsEnabled) await this.reportModels();
    return this.agent === agent;
  }

  /**
   * Puts back the settings the driver still runs with after it refused a
   * change, and writes them as a `session.configured` (with an id of its
   * own: no command asked for it), the whole configuration in effect.
   *
   * @param applied - Settings the driver last applied.
   */
  private revertSettings(applied: AgentSettings): Promise<void> {
    return this.inComposerSlot(() => this.writeRevertedSettings(applied));
  }

  /**
   * The body of {@link SessionRuntime.revertSettings}, run in the composer slot.
   *
   * @param applied - Settings the driver last applied.
   */
  private async writeRevertedSettings(applied: AgentSettings): Promise<void> {
    const { state } = this.store;
    const { session } = state;
    session.model = applied.model;
    session.effort = applied.effort;
    if (applied.agentOptions === undefined) delete session.agentOptions;
    else session.agentOptions = applied.agentOptions;
    // Saved with the state as pending, like a configure command's event, so a
    // restart before the append still writes it once (see `start`).
    const event = {
      type: 'session.configured' as const,
      payload: {
        commandId: randomUUID(),
        ...this.settings,
        approvalMode: session.approvalMode ?? LEGACY_APPROVAL_MODE,
      },
    };
    state.pendingComposerEvent = event;
    try {
      await this.store.save();
    } catch (error) {
      this.failStorage(error);
      return;
    }
    if ((await this.emit(event)) && state.pendingComposerEvent === event) {
      state.pendingComposerEvent = undefined;
    }
  }

  /**
   * Records agent options the driver reports the agent turned off on its own.
   *
   * @remarks
   * They leave the applied and attempted settings, so a new driver instance
   * is not asked for them again. The session's settings drop them too, and
   * the configuration in effect is published, unless a newer command changed
   * the settings meanwhile (the next turn applies it, and the agent may
   * refuse again).
   *
   * @param names - The options turned off.
   */
  private async dropRefusedOptions(names: readonly AgentOptionName[]): Promise<void> {
    if (this.halted || this.quiescing || this.appliedSettings === null) return;
    const strip = (settings: AgentSettings): AgentSettings => {
      const { agentOptions, ...selection } = settings;
      const kept = Object.fromEntries(
        Object.entries(agentOptions ?? {}).filter(
          ([name]) => !(names as readonly string[]).includes(name),
        ),
      );
      return Object.keys(kept).length === 0 ? selection : { ...selection, agentOptions: kept };
    };
    const current = isDeepStrictEqual(this.settings, this.appliedSettings);
    this.appliedSettings = strip(this.appliedSettings);
    this.attemptedSettings = strip(this.attemptedSettings);
    if (current && !isDeepStrictEqual(this.settings, this.appliedSettings)) {
      await this.revertSettings(this.appliedSettings);
    }
  }

  /**
   * Stops the driver for good after a fatal driver error: records a fatal
   * `agent.error`, aborts the running turn (reported with stop reason
   * `error`) and closes the driver. Queued prompts wait for the server's
   * detach, which records their cancellation.
   * Idempotent.
   *
   * @param error - The fatal error.
   * @param turnId - Turn running when it happened, or null.
   */
  private async failAgent(error: FatalDriverError, turnId: string | null): Promise<void> {
    if (this.agent === null) return;
    this.agentFailure = error.message;
    this.deps.log.error('Agent driver stopped by a fatal error', {
      code: error.code,
      error: error.message,
    });
    if (this.turn !== null) {
      this.turn.fatal = true;
      this.turn.controller.abort();
    }
    const reported = this.emit({
      type: 'agent.error',
      payload: { turnId, message: truncate(error.message), code: error.code, fatal: true },
    });
    await Promise.all([reported, this.closeAgent()]);
  }

  private async applyHandoff(
    command: Extract<RunnerCommand, { kind: 'session.handoff' }>,
    reply: CommandReply,
  ): Promise<void> {
    const { state } = this.store;
    const { commandId, transition, selection, conversationContext } = command;
    if (state.detached || this.halted) {
      reply.reject('Session is detached');
      return;
    }
    if (transition.action === 'requested') {
      state.handoffPauseId = transition.handoffId;
      this.handoffAdmission.abort();
      this.turn?.controller.abort();
      this.cue?.abort.abort();
      this.settlePullRequests({ kind: 'stopped' });
      this.clearCredentials();
      await this.store.save();
      await this.ready;
      await this.loop;
      await this.cue?.finished;
      await this.closeAgent();
      this.agentCredential = null;
      await this.deps.browser?.sessionClosing();
      await this.cancelQueuedPrompts('handoff');
      state.queuedPrompts = [];
      this.queue.length = 0;
    } else {
      if (state.handoffPauseId !== transition.handoffId) {
        reply.reject('The session is paused for a different handoff');
        return;
      }
      this.clearCredentials();
      if (transition.action === 'accepted') {
        if (selection === undefined) {
          reply.reject('Handoff requires an agent selection');
          return;
        }
        await removeHandoffCredentials(this.store.dir, this.deps.dataDir);
        state.session.driver = selection.driver;
        state.session.model = selection.model;
        state.session.effort = null;
        // Options belong to the previous driver and model, like the effort.
        delete state.session.agentOptions;
        // Native conversation ids may live in the sender's login home.
        // The server provides the durable conversation instead.
        delete state.driverConversationId;
        if (conversationContext === undefined) delete state.session.conversationContext;
        else state.session.conversationContext = conversationContext;
        this.contextDelivered = false;
        this.lastModelReport = null;
      }
      this.agentFailure = null;
      const workdir = state.session.workdir ?? workspaceRoot(this.deps.dataDir);
      const started = await this.resumeHandoffAgent(workdir);
      if (!started && transition.action === 'accepted') {
        reply.reject('Could not start the agent with the selected account');
        return;
      }
      // Returning to the sender completes the invitation even when the driver
      // fails to start. The agent error and the handoff fence are independent.
      if (started && state.session.recoveredWorkspace === true) {
        await this.emit({
          type: 'session.ready',
          payload: { workdir, driver: state.session.driver, runnerVersion: RUNNER_VERSION },
        });
      }
      delete state.handoffPauseId;
      this.handoffAdmission = new AbortController();
    }
    await this.commitComposerEvent(
      commandId,
      {
        type: 'session.handoff',
        payload: { ...transition, commandId },
      },
      reply,
    );
    if (transition.action !== 'requested') await this.enableModelReports();
  }

  private async resumeHandoffAgent(workdir: string): Promise<boolean> {
    if (this.projectEnvironment === null) {
      try {
        this.projectEnvironment = await this.loadProjectEnvironment(this.attachAbort.signal);
      } catch (error) {
        this.agentFailure = truncate(secrets.redact(errorMessage(error)));
      }
      if (this.projectEnvironment === null) {
        this.agentFailure ??= 'Could not fetch the project environment';
        await this.emit({
          type: 'agent.error',
          payload: {
            turnId: null,
            code: 'environment_unavailable',
            fatal: false,
            message: this.agentFailure,
          },
        });
        return false;
      }
    }
    return (await this.prepareAgentCredential()) && (await this.startAgent(workdir));
  }

  private canRunTurns(): boolean {
    return (
      !this.halted &&
      !this.attachAbort.signal.aborted &&
      !this.store.state.detached &&
      this.store.state.handoffPauseId === undefined &&
      this.agentFailure === null
    );
  }

  /** Starts the turn loop if prompts are waiting and it is not running. */
  private kick(): void {
    if (this.loop !== null || !this.canRunTurns() || this.queue.length === 0) return;
    this.loop = (async () => {
      await this.ready;
      for (;;) {
        for (let pending = this.composerWrite; pending !== null; pending = this.composerWrite) {
          await pending;
        }
        if (!this.canRunTurns()) return;
        const prompt = this.queue[0];
        if (prompt === undefined) return;
        const endpoint = this.deps.environmentEndpoint;
        const refusal =
          endpoint !== undefined && this.deps.checkTurnAdmission?.()
            ? await admitTurn(
                endpoint,
                this.store.sessionId,
                prompt.commandId,
                this.store.lastSeq,
                AbortSignal.any([this.attachAbort.signal, this.handoffAdmission.signal]),
              )
            : null;
        while (this.composerWrite !== null) await this.composerWrite;
        if (refusal === 'aborted' || !this.canRunTurns()) return;
        if (this.queue[0] !== prompt) continue;
        this.queue.shift();
        if (refusal !== null) {
          if (
            !(await this.emit({
              type: 'prompt.cancelled',
              payload: { commandId: prompt.commandId, reason: refusal },
            }))
          )
            return;
          const state = this.store.state;
          state.queuedPrompts = state.queuedPrompts.filter(
            ({ commandId }) => commandId !== prompt.commandId,
          );
          try {
            await this.store.save();
          } catch (error) {
            this.failStorage(error);
            return;
          }
          continue;
        }
        await this.runTurn(prompt);
      }
    })()
      .catch((error: unknown) => {
        this.deps.log.error('Turn loop failed', { error: errorMessage(error) });
      })
      .finally(() => {
        this.loop = null;
        this.kick();
      });
  }

  /**
   * Runs one turn: `turn.started`, the driver, `turn.completed`. A driver
   * exception becomes `agent.error` and stop reason `error`; anything after
   * an abort is reported as `cancelled`.
   *
   * @param prompt - The prompt.
   */
  private async runTurn(prompt: QueuedPrompt): Promise<void> {
    await this.driverReattach.beforeTurn(async () => {
      await this.closeAgent();
      const workdir = this.store.state.session.workdir ?? workspaceRoot(this.deps.dataDir);
      return (await this.prepareAgentCredential()) && (await this.startAgent(workdir));
    });
    if (this.stopped()) return;
    const settings = this.settings;
    const usageSource = this.agentUsesGateway ? 'gateway' : 'driver';
    const turnId = turnIdFor(prompt.commandId);
    const active: ActiveTurn = {
      turnId,
      controller: new AbortController(),
      permissions: new Map(),
      toolKinds: new Map(),
      redaction: new TurnTextRedaction(secrets, (event) => {
        const body = this.boundedDriverEvent(event, turnId);
        if (body !== null) void this.writeEvent(body);
      }),
      finished: false,
    };
    this.turn = active;
    // The agent runs only once its turn is durable: turn.started on disk,
    // then the prompt removed from the persisted queue. Either write failing
    // stops the runtime first; the prompt then stays queued on disk.
    if (
      !(await this.emit({ type: 'turn.started', payload: { turnId, commandId: prompt.commandId } }))
    ) {
      this.turn = null;
      return;
    }
    const { state } = this.store;
    const queued = state.queuedPrompts;
    state.queuedPrompts = queued.filter((p) => p.commandId !== prompt.commandId);
    try {
      await this.store.save();
    } catch (error) {
      state.queuedPrompts = queued;
      this.turn = null;
      this.failStorage(error);
      return;
    }

    let stopReason: StopReason;
    let usage: TokenUsage | null = null;
    const signal = active.controller.signal;
    const shutdown = this.attachAbort.signal;
    const turnSignal = AbortSignal.any([signal, shutdown]);
    const workdir = state.session.workdir ?? workspaceRoot(this.deps.dataDir);
    let before: ReadonlyMap<string, string> | null = null;
    const filesDeadlineMs = this.deps.turnFilesDeadlineMs;
    // A review turn starts with the checkout of the commit to review.
    const reviewProblem = await this.reviews.begin(turnId, prompt.source, turnSignal);
    try {
      if (this.agent === null) {
        stopReason = 'error';
        await this.emit({
          type: 'agent.error',
          payload: {
            turnId,
            message: truncate(this.agentFailure ?? 'No agent driver is running for this session'),
            code: 'driver_unavailable',
            fatal: true,
          },
        });
      } else if (reviewProblem !== null) {
        // The commit to review could not be checked out: the agent does not run.
        stopReason = 'error';
        await this.emit({
          type: 'agent.error',
          payload: {
            turnId,
            message: truncate(reviewProblem),
            code: 'review_checkout_failed',
            fatal: false,
          },
        });
      } else {
        const agent = this.agent;
        const refs = prompt.attachments;
        let attachments: DriverAttachment[] | undefined;
        if (refs?.[0] !== undefined) {
          if (this.deps.attachmentDownloads === undefined)
            throw new AttachmentUnavailableError(refs[0].name);
          attachments = await this.deps.attachmentDownloads.prepare(
            this.store.sessionId,
            this.store.dir,
            refs,
            turnSignal,
          );
        }
        const repositories = state.session.repositories ?? [];
        before = await snapshotWorkspaceFiles(
          workdir,
          repositories.length > 1 ? repositories.map(({ folderName }) => folderName) : [],
          turnSignal,
          filesDeadlineMs,
        );
        const result = await this.runDriverTurn(agent, active, prompt, settings, attachments);
        stopReason = signal.aborted ? 'cancelled' : result.stopReason;
        usage = result.usage;
      }
    } catch (error) {
      active.redaction.finish(false);
      if (error instanceof FatalDriverError) {
        await this.failAgent(error, turnId);
        stopReason = 'error';
      } else if (signal.aborted) {
        stopReason = 'cancelled';
      } else {
        stopReason = 'error';
        const code =
          error instanceof AttachmentUnavailableError ? 'attachment_unavailable' : 'driver_error';
        if (code === 'driver_error')
          this.deps.log.error('Driver failed during a turn', {
            turnId,
            error: errorMessage(error),
          });
        await this.emit({
          type: 'agent.error',
          payload: {
            turnId,
            message: truncate(errorMessage(error)),
            code,
            fatal: false,
          },
        });
      }
    }
    active.finished = true;
    if (active.fatal === true) stopReason = 'error';
    active.redaction.finish(stopReason === 'end_turn');
    if (before !== null && !this.halted) {
      const files = await diffWorkspaceFiles(
        workdir,
        turnId,
        before,
        this.filesAbort.signal,
        filesDeadlineMs,
      );
      if (files !== null) await this.emitFilesChanged(files);
    }
    for (const pending of active.permissions.values()) pending.settle('deny', null, 'cancelled');
    // "Agent is browsing" turns off before the turn ends, and names it.
    await this.deps.browser?.turnEnding();
    this.turn = null;
    this.reviews.end(turnId);
    // A push of this turn is reported within it.
    await this.checkPush();
    await this.emit({
      type: 'turn.completed',
      payload: { turnId, stopReason, usage, usageSource },
    });
  }

  /**
   * Allows a cooperative cancel first. If the driver is still waiting for a
   * response at the deadline, closes it before another turn can start.
   *
   * @param agent - The running driver.
   * @param active - The running turn.
   * @param prompt - The queued prompt.
   * @param settings - Model and effort captured at the start of the turn.
   * @param attachments - Verified files for the driver, when the prompt named any.
   * @returns The turn result, or a cancelled result while detaching or halting.
   * @throws FatalDriverError when a cancellation times out in an attached session.
   */
  private async runDriverTurn(
    agent: AgentSession,
    active: ActiveTurn,
    prompt: QueuedPrompt,
    settings: AgentSettings,
    attachments: DriverAttachment[] | undefined,
  ): Promise<TurnResult> {
    const signal = active.controller.signal;
    if (signal.aborted) return { stopReason: 'cancelled', usage: null };
    const shutdown = this.attachAbort.signal;
    let cancelTimer: ReturnType<typeof setTimeout> | undefined;
    let detachTimer: ReturnType<typeof setTimeout> | undefined;
    let onAbort!: () => void;
    let onShutdown!: () => void;
    const expired = new Promise<null>((resolve) => {
      onAbort = () => {
        if (!shutdown.aborted) {
          cancelTimer = setTimeout(resolve, this.agentDeadlines.agentCancelGraceMs, null);
        }
      };
      onShutdown = () => {
        // A detach can follow a cancel. Keep the earlier deadline if it is sooner.
        detachTimer = setTimeout(resolve, this.agentDeadlines.agentDetachGraceMs, null);
      };
    });
    signal.addEventListener('abort', onAbort, { once: true });
    shutdown.addEventListener('abort', onShutdown, { once: true });
    const run = async (): Promise<TurnResult> => {
      const configured = await this.applySettings(agent, settings, active.turnId, signal);
      signal.throwIfAborted();
      if (!configured) return { stopReason: 'cancelled', usage: null };
      await this.applyApprovalMode(agent, active);
      signal.throwIfAborted();
      return agent.runTurn(this.turnContext(active, prompt, attachments));
    };
    let result: TurnResult | null;
    try {
      result = await Promise.race([run(), expired]);
    } finally {
      signal.removeEventListener('abort', onAbort);
      shutdown.removeEventListener('abort', onShutdown);
      clearTimeout(cancelTimer);
      clearTimeout(detachTimer);
    }
    if (result !== null) return result;
    active.finished = true;
    if (this.agent === agent && !this.halted && !this.store.state.detached) {
      throw new FatalDriverError(
        'Agent did not respond before the cancellation deadline',
        'driver_cancel_timeout',
      );
    }
    await this.closeAgent();
    return { stopReason: 'cancelled', usage: null };
  }

  /**
   * Builds the context given to the driver for one turn.
   *
   * @param active - The turn.
   * @param prompt - The queued prompt.
   * @param attachments - Verified files for the driver, when the prompt named any.
   * @returns The context.
   */
  private turnContext(
    active: ActiveTurn,
    prompt: QueuedPrompt,
    attachments: DriverAttachment[] | undefined,
  ): TurnContext {
    const context = this.contextDelivered
      ? undefined
      : this.store.state.session.conversationContext;
    this.contextDelivered = true;
    return {
      turnId: active.turnId,
      text:
        context === undefined
          ? prompt.text
          : [
              'The following JSON is recent conversation history for context.',
              context,
              'Respond to the current message below.',
              prompt.text,
            ].join('\n\n'),
      attachments,
      ...(prompt.source === undefined ? {} : { source: prompt.source }),
      signal: active.controller.signal,
      emit: (event: DriverEvent, writerId?: string) => {
        if (active.finished) {
          this.deps.log.warn('Ignoring a driver event emitted after its turn ended', {
            type: event.type,
          });
          return;
        }
        if (!(DRIVER_EVENT_TYPES as readonly string[]).includes(event.type)) {
          throw new Error(`Drivers may not emit "${event.type}" events`);
        }
        switch (event.type) {
          case 'assistant.delta':
          case 'reasoning.delta':
            active.redaction.push(
              {
                type: event.type,
                payload: parseEventPayload(event.type, event.payload),
              },
              writerId,
            );
            return;
          case 'task.started':
          case 'task.updated':
          case 'task.ended':
          case 'plan.updated':
          case 'usage.updated':
            this.onDriverSessionEvent(event);
            return;
          default:
            break;
        }
        const body = this.boundedDriverEvent(event, active.turnId);
        if (body !== null) {
          if (body.type === 'tool.call')
            active.toolKinds.set(body.payload.toolCallId, body.payload.kind);
          void this.emit(body);
        }
        // A command may have pushed the branch (also when its result was too large to record).
        if (
          event.type === 'tool.result' &&
          active.toolKinds.get(event.payload.toolCallId) === 'execute'
        ) {
          void this.checkPush();
        }
      },
      requestPermission: (request) => this.requestPermission(active, request),
    };
  }

  /**
   * Applies redaction and size limits before a driver event enters the log.
   * @param event - Event from the driver.
   * @param turnId - Active turn for any size error, or null between turns.
   * @returns The event body, or null when it exceeds the budget.
   * @throws ZodError when the payload violates the protocol.
   */
  private boundedDriverEvent(event: DriverEvent, turnId: string | null): EventBody | null {
    const parsed = parseEventPayload(event.type, event.payload);
    try {
      const payload = boundEventPayload(
        secrets.redactEventPayload(event.type, parsed),
        this.deps.eventPayloadBytes,
      );
      return { type: event.type, payload } as EventBody;
    } catch (error) {
      if (!(error instanceof EventTooLargeError)) throw error;
      this.reportOversized(turnId, event.type, error);
      return null;
    }
  }

  /**
   * Fits the file summary in the event budget by omitting whole entries.
   * @param payload - Turn totals and workspace paths before redaction.
   */
  private async emitFilesChanged(payload: EventPayload<'files.changed'>): Promise<void> {
    const clean = secrets.redactEventPayload('files.changed', payload);
    const budget = this.deps.eventPayloadBytes;
    if (budget === undefined) {
      await this.emit({ type: 'files.changed', payload: clean });
      return;
    }
    const files: typeof clean.files = [];
    const bounded = { ...clean, files };
    let bytes = Buffer.byteLength(JSON.stringify(bounded));
    for (const file of clean.files) {
      bytes += Buffer.byteLength(JSON.stringify(file)) + Number(files.length > 0);
      if (bytes > budget) break;
      files.push(file);
    }
    await this.emit({ type: 'files.changed', payload: bounded });
  }

  /**
   * Emits `permission.requested` and waits for the user's answer or the
   * turn's cancellation, then emits `permission.resolved`.
   *
   * @param active - The turn.
   * @param request - What the driver asks.
   * @param orchestrator - The operation and local socket lifetime for an orchestrator command.
   * @returns The decision given to the driver.
   * @throws ZodError when the request does not match the protocol schema.
   */
  private requestPermission(
    active: ActiveTurn,
    request: PermissionRequest,
    orchestrator?: { op: OrchestratorToolOp; signal: AbortSignal },
  ): Promise<PermissionDecision> {
    const signal =
      orchestrator === undefined
        ? active.controller.signal
        : AbortSignal.any([active.controller.signal, orchestrator.signal]);
    if (signal.aborted || active.finished) {
      return Promise.resolve({ decision: 'deny', optionId: null });
    }
    const { turnId } = active;
    const requestId = `perm-${randomUUID()}`;
    let payload: EventPayload<'permission.requested'>;
    try {
      payload = boundEventPayload(
        secrets.redactEventPayload(
          'permission.requested',
          parseEventPayload('permission.requested', {
            turnId,
            requestId,
            toolCallId: request.toolCallId,
            title: request.title,
            description: request.description,
            options: request.options,
            // The agent's own judgement asks: the person answers (and the
            // server notifies), never the fixed rule.
            ...(orchestrator === undefined &&
            active.switchingTo === undefined &&
            active.agentDecides === true
              ? { agentDecides: true }
              : {}),
          }),
        ),
        this.deps.eventPayloadBytes,
      );
    } catch (error) {
      if (!(error instanceof EventTooLargeError)) throw error;
      // The user could never see it: deny rather than wait forever.
      this.reportOversized(turnId, 'permission.requested', error);
      return Promise.resolve({ decision: 'deny', optionId: null });
    }
    const requested = this.emit({ type: 'permission.requested', payload });
    const automatic =
      orchestrator !== undefined
        ? decideOrchestratorToolApproval(
            this.approvalMode ?? LEGACY_APPROVAL_MODE,
            orchestrator.op,
            payload.options,
          )
        : active.switchingTo !== undefined
          ? decideApproval(active.switchingTo, {
              options: payload.options,
              toolKind:
                request.toolCallId === null
                  ? null
                  : (active.toolKinds.get(request.toolCallId) ?? null),
            })
          : this.approvalMode === undefined || active.agentDecides === true
            ? undefined
            : decideApproval(this.approvalMode, {
                options: payload.options,
                toolKind:
                  request.toolCallId === null
                    ? null
                    : (active.toolKinds.get(request.toolCallId) ?? null),
              });
    if (automatic?.action === 'allow') {
      const { decision, optionId } = automatic.choice;
      const resolved = this.emit({
        type: 'permission.resolved',
        payload: { turnId, requestId, decision, optionId, source: 'approval_mode' },
      });
      return Promise.all([requested, resolved]).then(([written, answered]) =>
        written && answered ? { decision, optionId } : { decision: 'deny', optionId: null },
      );
    }
    return new Promise((resolve) => {
      const onAbort = (): void => {
        settle('deny', null, 'cancelled');
      };
      const settle: PendingPermission['settle'] = (decision, optionId, source) => {
        if (!active.permissions.delete(requestId)) return;
        signal.removeEventListener('abort', onAbort);
        void this.emit({
          type: 'permission.resolved',
          payload: { turnId, requestId, decision, optionId, source },
        });
        resolve({ decision, optionId });
      };
      active.permissions.set(requestId, { options: payload.options, settle });
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  /**
   * Applies the session's tool approval policy, relays an orchestrator request and records a spawn.
   * @param message - The validated request of this session.
   * @param send - Relays the request to the server and waits for its result.
   * @param waitingForPermission - Extends the CLI's deadline while a user can answer.
   * @param signal - Aborted when the CLI disconnects.
   * @returns The tool result.
   */
  async orchestratorTool(
    message: OrchestratorRequestMessage,
    send: (message: OrchestratorRequestMessage) => Promise<OrchestratorToolResult>,
    waitingForPermission: () => void,
    signal: AbortSignal,
  ): Promise<OrchestratorToolResult> {
    const closed = (): boolean => this.halted || this.store.state.detached !== null;
    if (closed()) {
      return toolError('session_closed', 'The orchestrator session has ended.');
    }
    const { request } = message;
    const active = this.turn?.finished === false ? this.turn : null;
    const turnEnded = (): boolean =>
      active !== null && (active.finished || active.controller.signal.aborted);
    const options: PermissionOption[] = [
      { optionId: 'allow', label: 'Allow once', kind: 'allow_once' },
      { optionId: 'deny', label: 'Deny', kind: 'reject_once' },
    ];
    const mode = this.approvalMode ?? LEGACY_APPROVAL_MODE;
    const approval = decideOrchestratorToolApproval(mode, request.op, options);
    if (active !== null) {
      if (approval.action === 'ask') waitingForPermission();
      const { decision } = await this.requestPermission(
        active,
        {
          toolCallId: null,
          title: request.op,
          description:
            request.op === 'create_worker'
              ? request.title
              : 'workerSessionId' in request
                ? request.workerSessionId
                : null,
          options,
        },
        { op: request.op, signal },
      );
      if (decision !== 'allow') return toolError('forbidden', 'The tool call was not approved.');
    } else if (approval.action === 'ask') {
      return toolError('forbidden', 'This operation needs approval during an active turn.');
    }
    if (closed() || signal.aborted || turnEnded()) {
      return toolError('session_closed', 'The tool call ended before it could be sent.');
    }
    const result = await send(message);
    if (!closed() && result.status === 'ok' && result.response.op === 'create_worker') {
      const { worker } = result.response;
      const {
        sessionId: workerSessionId,
        title,
        driver,
        model,
        effort,
        approvalMode,
        branch,
      } = worker;
      if (!this.store.recovered.spawnedWorkerIds.has(workerSessionId)) {
        let recording = this.recordingSpawns.get(workerSessionId);
        if (recording === undefined) {
          recording = this.emit({
            type: 'worker.spawned',
            payload: {
              requestId: message.requestId,
              turnId: active?.turnId ?? null,
              toolCallId: null,
              workerSessionId,
              title,
              driver,
              model,
              effort,
              approvalMode,
              branch,
            },
          }).finally(() => this.recordingSpawns.delete(workerSessionId));
          this.recordingSpawns.set(workerSessionId, recording);
        }
        await recording;
      }
    }
    return result;
  }

  /**
   * Records, instead of an event too large to deliver, a non-fatal
   * `agent.error` saying it was dropped.
   *
   * @param turnId - Turn of the dropped event.
   * @param type - Its type.
   * @param error - Why it could not be bounded.
   */
  private reportOversized(turnId: string | null, type: string, error: EventTooLargeError): void {
    this.deps.log.warn('Dropping an event too large to deliver', { type, size: error.size });
    void this.emit({
      type: 'agent.error',
      payload: {
        turnId,
        message: `A ${type} event was too large to record (${String(error.size)} bytes) and was dropped`,
        code: 'event_too_large',
        fatal: false,
      },
    });
  }

  /**
   * Resolves a pending permission request with the user's answer.
   *
   * @remarks
   * Uses the protocol's single choice rule ({@link choosePermissionOption}):
   * an option that is unknown or contradicts the decision resolves to deny,
   * so a malformed or tampered answer can never let an action through.
   *
   * @param requestId - Request id from `permission.requested`.
   * @param decision - Allow or deny.
   * @param optionId - Option chosen in the UI, or null.
   */
  private answerPermission(
    requestId: string,
    decision: 'allow' | 'deny',
    optionId: string | null,
  ): void {
    const pending = this.turn?.permissions.get(requestId);
    if (pending === undefined) {
      this.deps.log.warn('Permission answer for an unknown or finished request', { requestId });
      return;
    }
    const choice = choosePermissionOption(pending.options, decision, optionId);
    if (choice.mismatch) {
      this.deps.log.warn('Contradictory permission answer resolved to deny', {
        requestId,
        decision,
        optionId,
      });
    }
    pending.settle(choice.decision, choice.optionId, 'user');
  }

  /** Aborts the running turn, if any. Queued prompts stay queued. */
  private cancelTurn(): void {
    if (this.turn === null) {
      this.deps.log.info('Cancel requested with no turn running');
      return;
    }
    this.turn.controller.abort();
  }

  /**
   * Detaches the session: drops queued prompts, aborts startup and cancels
   * the running turn with a deadline, closes the driver and emits
   * `session.detached` last.
   *
   * @param reason - Reason from the command, copied into the event.
   */
  private async detach(reason: string): Promise<void> {
    this.queue.length = 0;
    this.attachAbort.abort();
    this.cue?.abort.abort();
    this.turn?.controller.abort();
    this.settlePullRequests({ kind: 'stopped' });
    this.clearCredentials();
    await this.ready;
    await this.loop;
    await this.closeAgent();
    // Closed without an event: `session.detached` says the browser is gone.
    await this.deps.browser?.sessionClosing();
    await this.cancelDetachedPrompts();
    await this.cue?.finished;
    if (reason !== AGENT_ACCOUNT_REVOKED) {
      const { workdir, scripts } = this.store.state.session;
      const signal = this.haltAbort.signal;
      // A member deferred on wake still has a checkout and Cleanup steps.
      if (this.projectEnvironment === null && workdir !== null && scripts?.cleanup.length) {
        this.projectEnvironment = await this.loadProjectEnvironment(signal).catch(
          (error: unknown) => {
            this.deps.log.warn('Could not load the project environment for Cleanup', {
              error: secrets.redact(errorMessage(error)),
            });
            return null;
          },
        );
      }
      const workspace = this.scriptWorkspace();
      if (workspace !== null) await this.scripts.cleanup(workspace, signal);
    }
    this.projectEnvironment = null;
    this.agentCredential = null;
    await this.emit({ type: 'session.detached', payload: { reason } });
    this.deps.log.info('Session detached', { reason });
  }

  /** Records each remaining queued prompt as detached, including on restart. */
  private async cancelDetachedPrompts(): Promise<void> {
    await this.cancelQueuedPrompts('detached');
  }

  private async cancelQueuedPrompts(reason: 'detached' | 'handoff'): Promise<void> {
    const { state, recovered } = this.store;
    for (const { commandId } of state.queuedPrompts) {
      if (
        recovered.cancelledPromptIds.has(commandId) ||
        recovered.startedTurnIds.has(turnIdFor(commandId))
      )
        continue;
      if (
        !(await this.emit({
          type: 'prompt.cancelled',
          payload: { commandId, reason },
        }))
      )
        return;
    }
  }

  /** Closes the driver session once and shares cleanup with concurrent callers. */
  private async closeAgent(): Promise<void> {
    const agent = this.agent;
    this.agentUsesGateway = false;
    if (agent !== null) {
      this.agent = null;
      this.closingAgent = Promise.resolve()
        .then(() => agent.close())
        .catch((error: unknown) => {
          this.deps.log.warn('Agent driver failed to close', { error: errorMessage(error) });
        });
    }
    await this.closingAgent;
    for (const taskId of this.tasks.keys()) {
      this.tasks.delete(taskId);
      await this.emit({
        type: 'task.ended',
        payload: { taskId, status: 'lost', exitCode: null, summary: null, commandId: null },
      });
    }
  }

  /**
   * Records an intervening event after any pending turn text.
   * @param body - Event type and payload.
   * @returns True when the event is on disk.
   */
  private emit(body: EventBody): Promise<boolean> {
    this.driverReattach.observe(body);
    this.turn?.redaction.pause();
    if (
      ((this.deps.wakeAttemptId !== undefined && !this.reportedWake) ||
        this.store.state.handoffPauseId !== undefined) &&
      body.type === 'agent.error' &&
      body.payload.fatal
    ) {
      this.agentFailure ??= body.payload.message;
      return this.writeEvent({ ...body, payload: { ...body.payload, fatal: false } });
    }
    return this.writeEvent(body);
  }

  /**
   * Appends an explicit worker report to the same buffer as its session events.
   * @param report - Validated report carrying its receipt ID.
   * @returns A receipt once the report is durable locally, or a tool error.
   */
  async recordWorkerReport(report: WorkerReportPayload): Promise<ToolResponse> {
    if ((this.store.state.session.role ?? 'worker') !== 'worker' || this.stopped()) {
      return { exitCode: 1, stdout: '', stderr: 'Only a live worker session can file a report\n' };
    }
    if (this.deps.workerUpdatesEnabled?.() !== true) {
      return { exitCode: 1, stdout: '', stderr: 'The server has not enabled worker reports\n' };
    }
    const clean = WorkerReportPayloadSchema.safeParse(
      secrets.redactEventPayload('worker.report', report),
    );
    if (!clean.success) {
      return { exitCode: 1, stdout: '', stderr: 'Report fields are invalid after redaction\n' };
    }
    const written = await this.emit({ type: 'worker.report', payload: clean.data });
    return written
      ? { exitCode: 0, stdout: `Recorded report ${report.id}\n`, stderr: '' }
      : {
          exitCode: 1,
          stdout: '',
          stderr: `Could not record report. Retry with --id ${report.id}\n`,
        };
  }

  /**
   * Records an activity change observed before the server negotiated support.
   * @returns When any queued activity has been written.
   */
  async publishWorkerActivity(): Promise<void> {
    if (this.stopped() || this.deps.workerUpdatesEnabled?.() !== true) return;
    const update = this.workerActivity.next();
    if (update !== null) await this.writeEvent(update);
  }

  /**
   * Appends an event to the buffer and notifies the runner. Does nothing once
   * halted. A failed write stops the runtime (`failStorage`):
   * the history would otherwise silently miss the event while the agent goes on.
   *
   * @param body - Event type and payload.
   * @returns True when the event is on disk.
   */
  private async writeEvent(body: EventBody): Promise<boolean> {
    if (this.halted) return false;
    try {
      // Known secret values never enter the history (F07).
      const clean = {
        ...body,
        payload: secrets.redactEventPayload(body.type, body.payload),
      } as EventBody;
      this.workerActivity.observe(clean);
      const update =
        this.deps.workerUpdatesEnabled?.() === true ? this.workerActivity.next() : null;
      // Detach remains the last event even when it also changes the worker's activity.
      if (body.type === 'session.detached' && update !== null) {
        await Promise.all([this.store.append(update), this.store.append(clean)]);
      } else {
        const writing = this.store.append(clean);
        if (update === null) await writing;
        else await Promise.all([writing, this.store.append(update)]);
      }
      this.deps.onEvent(this.sessionId);
      return true;
    } catch (error) {
      this.deps.log.error('Could not write an event to the buffer', {
        type: body.type,
        error: errorMessage(error),
      });
      this.failStorage(error);
      return false;
    }
  }

  /**
   * Stops the runtime after a persistence failure: no further event, turn or
   * command is processed, the running turn is aborted and the driver closed.
   * What is already on disk (queued prompts included) stays there: the runner
   * reloads the session from disk, as a new process would (`onStorageFailed`).
   * Idempotent.
   *
   * @param error - The write error.
   */
  private failStorage(error: unknown): void {
    if (this.storageError !== null) return;
    this.storageError = errorMessage(error);
    this.store.markFailed(error);
    this.deps.log.error('Session stopped: its buffer cannot be written', {
      error: this.storageError,
    });
    this.halted = true;
    this.filesAbort.abort();
    this.queue.length = 0;
    this.attachAbort.abort();
    this.haltAbort.abort();
    this.turn?.controller.abort();
    this.settlePullRequests({ kind: 'stopped' });
    this.clearCredentials();
    void this.closeAgent();
    void this.deps.browser?.sessionClosing();
    this.deps.onStorageFailed?.(this.sessionId);
  }
}

/**
 * Shortens a message to {@link MAX_ERROR_MESSAGE_LENGTH} characters, after
 * redacting known secrets (a secret cut by the limit would not be
 * recognised later).
 *
 * @param message - Message.
 * @returns The message, redacted, truncated with an ellipsis when too long.
 */
/**
 * A selection without some of its agent options.
 *
 * @param settings - The selection.
 * @param names - Options to leave out.
 * @returns The selection without them, or null when it has none of them:
 *   leaving them out would change nothing.
 */
function withoutAgentOptions(
  settings: AgentSettings,
  names: readonly AgentOptionName[],
): AgentSettings | null {
  const { agentOptions = {}, ...selection } = settings;
  const kept = Object.fromEntries(
    Object.entries(agentOptions).filter(([name]) => !(names as readonly string[]).includes(name)),
  );
  if (Object.keys(kept).length === Object.keys(agentOptions).length) return null;
  return Object.keys(kept).length === 0 ? selection : { ...selection, agentOptions: kept };
}

function truncate(message: string): string {
  const redacted = secrets.redact(message);
  return redacted.length > MAX_ERROR_MESSAGE_LENGTH
    ? `${sliceText(redacted, MAX_ERROR_MESSAGE_LENGTH - 1)}…`
    : redacted;
}
