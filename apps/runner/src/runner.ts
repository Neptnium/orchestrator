import { RESOURCE_TOOL_HELP } from './resources/cli.js';
import { runResourceTool } from './resources/resource-tool.js';
import { ResourceUsageReporter } from './resources/cgroup-usage.js';
import { runMemoryTool } from './tools/memory-tool.js';
import { runMergeTool } from './tools/merge-tool.js';
import { runContextTool } from './tools/context-tool.js';
import {
  AGENT_HOST_CAPABILITY,
  isCompatibleProtocol,
  MAX_COMMAND_RECEIPTS_PER_FRAME,
  normalizeAgentOptions,
  PROTOCOL_VERSION,
  RUNNER_WS_PATH,
  SESSION_RECOVERY_CAPABILITY,
  SHARED_SANDBOX_CAPABILITY,
  WORKER_REPORT_COMMAND,
  PROJECT_MEMORY_COMMAND,
  CONTEXT_COMMAND,
  type RunnerCapability,
  type BrowserRequestMessage,
  type RunnerCommand,
  type RunnerMessage,
  type ServerMessage,
  type SessionEvent,
  type WorkspaceRequestMessage,
  WORKSPACE_SEED_CAPABILITY,
} from '@app/protocol';
import type { KeyObject } from 'node:crypto';
import { access } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { HostedSandboxChannel } from './agent-host/sandbox-channel.js';
import { HostedSandboxDriver } from './agent-host/sandbox-driver.js';
import { FatalDriverError } from './drivers/agent-driver.js';
import { ArtifactUploads } from './artifacts/uploads.js';
import { AttachmentDownloads, removeStaleAttachments } from './attachments/downloads.js';
import { BrowserManager, type BrowserOverrides } from './browser/browser-manager.js';
import { DEFAULT_BROWSER_CONFIG } from './browser/config.js';
import { DEFAULT_CHUNK_MAX_BYTES, type RunnerConfig } from './config.js';
import {
  DEFAULT_CONNECTION_TIMINGS,
  ServerConnection,
  type ServerConnectionOptions,
  type ConnectionTimings,
} from './connection/server-connection.js';
import { createDriver, type DriverFactory } from './drivers/registry.js';
import { parseAgentCredentialKey } from './environment/agent-credential.js';
import { createLogger, errorMessage, type Logger } from './log.js';
import { SessionRuntime, type SessionGitDeps } from './session/session-runtime.js';
import { workerEventFrames } from './orchestrator/worker-frames.js';
import { MAX_EVENT_PAYLOAD_CHARS } from './session/event-bounds.js';
import {
  CompactedHistoryError,
  LostSessionBufferError,
  SessionStore,
  sessionsRoot,
} from './store/session-store.js';
import { recoveryWorkspaces, recoverWorkspace } from './store/workspace-recovery.js';
import {
  installPullRequestCommand,
  installToolCommand,
  toolPaths,
  type ToolPaths,
} from './tools/install.js';
import {
  ARTIFACT_TOOL_NAME,
  MERGE_TOOL_NAME,
  SUBMIT_REVIEW_TOOL_NAME,
  type ToolProgress,
  type ToolResponse,
} from './tools/tool-protocol.js';
import { ToolServer, type ParsedToolRequest } from './tools/tool-server.js';
import { commandAnswer, WORKER_COMMAND_NAME } from './orchestrator/commands.js';
import { OrchestratorRequests, toolError, validateRequest } from './orchestrator/requests.js';
import { RUNNER_VERSION } from './version.js';
import { secrets } from './secrets.js';
import { PreviewForwarder } from './preview/forwarder.js';
import { PortWatcher } from './preview/port-watcher.js';
import { workspaceRpc } from './workspace/rpc.js';

const EVENT_BUFFER_POLL_MS = 25;

/** Last fully sent sequence and next log position on this connection. */
interface ReplayCursor {
  seq: number;
  offset: number;
}

const SUPPORTED_CAPABILITIES: RunnerCapability[] = [
  'session.configure',
  'session.cancel_prompt',
  'prompt.queue_management',
  'approval_modes',
  'agent_options',
  'agent.models',
  'workspace.rpc',
  'plan.updated',
  'tool.updated',
  'tasks',
  'files.changed',
  'usage.updated',
  'git.credentials',
  'git.branches',
  'pull_requests',
  'prompt.source',
  'reviews',
  'orchestrator.prompts',
  'worker.updates',
  'automation.prompts',
  'session.transfer',
  'session.handoff',
  'scripts',
  'sandbox.sleep',
  SHARED_SANDBOX_CAPABILITY,
  'environment',
  'project.mcp',
  'command.receipts',
  'agent_credential.fetch',
  'model_gateway',
  'network.denied',
  WORKSPACE_SEED_CAPABILITY,
  SESSION_RECOVERY_CAPABILITY,
  AGENT_HOST_CAPABILITY,
  'git.repositories',
];

/**
 * Returns the base URL of the server's HTTP API from the runner's WebSocket
 * URL (`ws://server:3000` → `http://server:3000`).
 *
 * @param serverUrl - `ORCH_SERVER_URL`, normalized to `ws(s)://`.
 * @returns The same origin and path prefix over `http(s)://`.
 */
export function serverHttpUrl(serverUrl: string): string {
  return serverUrl.replace(/^ws(s?):/, 'http$1:');
}

/** Everything a {@link Runner} needs; only `config` is required. */
export interface RunnerOptions {
  /** Configuration (from the environment in production). */
  config: RunnerConfig;
  /** Logger; a JSON logger at `config.logLevel` by default. */
  log?: Logger;
  /** Driver factory; {@link createDriver} by default. */
  driverFactory?: DriverFactory;
  /** Connection timings, overriding {@link DEFAULT_CONNECTION_TIMINGS}. */
  timings?: Partial<ConnectionTimings>;
  /** Asks the process to suspend after going this long without a server. */
  orphanStop?: ServerConnectionOptions['orphanStop'];
  /** Delays between reloads of a session whose storage failed; 1 s doubling to 60 s by default. */
  storageRetry?: { initialDelayMs?: number; maxDelayMs?: number };
  /** Git and tool overrides (tests): tool paths, the pull request wait, the credential HTTP client. */
  git?: {
    tools?: Partial<ToolPaths>;
    pullRequestTimeoutMs?: number;
    fetch?: typeof fetch;
  };
  /** Browser launcher, binary and delays, for tests. */
  browser?: BrowserOverrides;
}

/**
 * The runner: owns the sessions of one sandbox, their on-disk buffers and the
 * WebSocket to the server.
 *
 * @remarks
 * Protocol (see docs/protocol.md): on every connection it sends `hello` with
 * the last seq it holds per session, waits for `welcome`, drops the sessions
 * the server closed, resends every buffered event after the server's
 * `acked` seq in order, in frames planned by encoded size (an event too
 * large for one frame goes as `event.chunk` parts). The sender reads a page
 * at a time and waits for space in the WebSocket's write queue. Live events
 * use the same path after they reach disk. Commands are handled one at a
 * time, idempotently by `commandId`.
 *
 * Several instances can run in one process (tests): all state is per
 * instance and on disk under `config.dataDir`.
 */
export class Runner {
  private readonly log: Logger;
  private readonly driverFactory: DriverFactory;
  private readonly hosted = new HostedSandboxChannel((frame) => this.send(frame));
  private readonly timings: ConnectionTimings;
  private readonly sessions = new Map<string, SessionRuntime>();
  /** Worktree registration, repository config and shallow fetches mutate shared Git state. */
  private workspacePreparation: Promise<void> = Promise.resolve();
  /** Permanently damaged buffers, omitted from hello until the server reattaches or closes them. */
  private readonly lostBuffers = new Set<string>();
  /** Replay positions on the current connection, absent until `welcome`. */
  private readonly cursors = new Map<string, ReplayCursor>();
  /** Sessions with work for the shared event sender. */
  private readonly pendingFlushes = new Set<string>();
  private flushTask: Promise<void> | null = null;
  /** Teardowns of sessions closed by the server, awaited by {@link Runner.stop}. */
  private readonly closing = new Set<Promise<void>>();
  private connection: ServerConnection | null = null;
  private welcomed = false;
  private turnAdmission = false;
  private workerUpdates = false;
  /** Reports the sandbox's cgroup usage while the server stores it. */
  private readonly resourceUsage = new ResourceUsageReporter({
    send: (message) => this.welcomed && this.send(message),
  });
  /** Incremented when a socket opens or closes, to invalidate its pending sends. */
  private epoch = 0;
  /** Tail of the command queue. */
  private commands: Promise<void> = Promise.resolve();
  private stopping = false;
  /** Pending reloads of sessions whose storage failed. */
  private readonly reloads = new Map<string, NodeJS.Timeout>();
  /** Last storage failure of each session, to grow the reload delay while failures continue. */
  private readonly storageFailures = new Map<string, { attempt: number; at: number }>();
  /**
   * Sessions that dropped a command (not acked) or could not rewind while
   * their storage failed: after their reload, the runner reconnects so the
   * server resends what it has not seen acked.
   */
  private readonly resendNeeded = new Set<string>();
  /** Where the runner's tools are. */
  private readonly tools: ToolPaths;
  /** The tool socket, once listening. */
  private toolServer: ToolServer | null = null;
  private artifactToolReady = false;
  private readonly artifactUploads: ArtifactUploads;
  private readonly attachmentDownloads: AttachmentDownloads;
  private orchestratorToolsReady = false;
  private readonly orchestratorRequests = new OrchestratorRequests();
  /** The sessions' browsers (see `browser/`). */
  private readonly browsers: BrowserManager;
  private readonly preview: PreviewForwarder;
  private readonly previewPorts: PortWatcher;
  /** Opens the agent credential the server seals to this sandbox; null without one. */
  private readonly agentCredentialKey: KeyObject | null;

  private get capabilities(): RunnerCapability[] {
    const capabilities = [...SUPPORTED_CAPABILITIES];
    if (this.artifactToolReady) capabilities.push('artifacts');
    if (this.orchestratorToolsReady) capabilities.push('orchestrator.tools');
    // The built-in adapters identify ordered text writers and consume local attachments.
    if (this.driverFactory === createDriver)
      capabilities.push('redaction.stream', 'prompt.attachments');
    if (this.browsers.available) capabilities.push('browser');
    if (process.platform === 'linux') capabilities.push('preview');
    return capabilities;
  }

  /**
   * Creates a stopped runner; call {@link Runner.start}.
   *
   * @param options - Configuration and injectable collaborators.
   */
  constructor(private readonly options: RunnerOptions) {
    this.log = options.log ?? createLogger(options.config.logLevel);
    // Values that must never appear in logs, events or frames (F07).
    secrets.add(options.config.runnerToken);
    secrets.add(options.config.agentCredentialKey);
    secrets.addFromEnv(process.env);
    this.agentCredentialKey =
      options.config.agentCredentialKey === undefined
        ? null
        : parseAgentCredentialKey(options.config.agentCredentialKey);
    this.driverFactory = options.driverFactory ?? createDriver;
    this.timings = { ...DEFAULT_CONNECTION_TIMINGS, ...options.timings };
    this.tools = toolPaths(options.config.dataDir, options.git?.tools);
    this.artifactUploads = new ArtifactUploads(
      serverHttpUrl(options.config.serverUrl),
      options.config.runnerToken,
      options.config.dataDir,
    );
    this.attachmentDownloads = new AttachmentDownloads(
      serverHttpUrl(options.config.serverUrl),
      options.config.runnerToken,
    );
    this.browsers = new BrowserManager({
      dataDir: options.config.dataDir,
      config: options.config.browser ?? DEFAULT_BROWSER_CONFIG,
      log: this.log.child({ component: 'browser' }),
      // Frames only travel on a welcomed connection, and are never queued here.
      sink: {
        bufferedBytes: () =>
          this.welcomed ? (this.connection?.bufferedBytes ?? Infinity) : Infinity,
        send: (frame) => this.welcomed && (this.connection?.sendBinary(frame) ?? false),
      },
      ...options.browser,
    });
    this.previewPorts = new PortWatcher(
      () => this.browsers.previewExclusions(),
      (ports) => {
        this.preview.updatePorts(ports);
        return this.send({ type: 'preview.ports', ports });
      },
    );
    this.preview = new PreviewForwarder(
      (port) => this.previewPorts.allows(port),
      (sessionId) => {
        const runtime = this.sessions.get(sessionId);
        const state = runtime?.store.state;
        return state?.attached === true && !state.detached && !runtime?.storageFailed;
      },
      (message) => this.welcomed && this.send(message),
    );
  }

  /** Root of the session buffers. */
  private get root(): string {
    return sessionsRoot(this.options.config.dataDir);
  }

  /**
   * Reloads every session buffer from disk, closes what a previous process
   * left unfinished, restarts drivers and connects to the server.
   *
   * @returns Resolves once connecting started.
   * @throws Error when the data directory cannot be read.
   */
  async start(): Promise<void> {
    const { config } = this.options;
    // Before any session: agents and git use the tools as soon as they run.
    await this.startTools();
    const stores = await SessionStore.loadAll(this.root, this.log, config.eventLogMaxBytes);
    // No turn runs yet: remove the attachment files a crash left half-written.
    await Promise.all(
      stores.map((store) =>
        removeStaleAttachments(store.dir).catch((error: unknown) => {
          this.log.warn('Could not remove stale attachment files', {
            sessionId: store.sessionId,
            error: errorMessage(error),
          });
        }),
      ),
    );
    await this.browsers.start();
    for (const store of stores) {
      this.sessions.set(store.sessionId, this.createRuntime(store));
    }
    this.log.info('Runner starting', {
      sandboxId: config.sandboxId,
      runnerVersion: RUNNER_VERSION,
      capabilities: this.capabilities,
      sessions: stores.length,
    });
    await Promise.all(
      [...this.sessions.values()].map((runtime) =>
        runtime.start(
          config.wakeSessionId !== undefined && config.wakeSessionId !== runtime.sessionId,
        ),
      ),
    );
    this.connection = new ServerConnection({
      url: `${config.serverUrl}${RUNNER_WS_PATH}`,
      token: config.runnerToken,
      timings: this.timings,
      orphanStop: this.options.orphanStop,
      log: this.log,
      handlers: {
        onOpen: () => {
          void this.onOpen().catch((error: unknown) => {
            this.log.error('Could not inspect session workspaces', { error: errorMessage(error) });
            this.connection?.reconnect();
          });
        },
        onMessage: (message) => {
          this.onMessage(message);
        },
        onClose: () => {
          this.epoch += 1;
          this.welcomed = false;
          this.resourceUsage.stop();
          this.orchestratorRequests.disconnect();
          this.hosted.disconnect();
          this.browsers.connectionClosed();
          this.previewPorts.stop();
          this.preview.close();
          this.cursors.clear();
          this.pendingFlushes.clear();
        },
      },
    });
    this.connection.start();
  }

  /**
   * Stops gracefully: closes the socket, finishes the command being handled,
   * stops every session without writing more events (an interrupted turn is
   * closed by the next runner process) and persists state.
   *
   * @returns Resolves once everything is on disk.
   */
  async stop(): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;
    this.log.info('Runner stopping');
    for (const timer of this.reloads.values()) clearTimeout(timer);
    this.reloads.clear();
    this.resourceUsage.stop();
    await this.connection?.stop();
    this.welcomed = false;
    this.orchestratorRequests.disconnect();
    await this.flushTask;
    await this.commands;
    const runtimes = [...this.sessions.values()];
    await Promise.all(runtimes.map((runtime) => runtime.halt()));
    await Promise.all(
      runtimes.map((runtime) => runtime.store.close({ save: !runtime.storageFailed })),
    );
    await Promise.all(this.closing);
    await this.toolServer?.close();
    await this.browsers.close();
    this.log.info('Runner stopped');
  }

  /**
   * Opens the tool socket and writes the pull request command. A failure is
   * logged: sessions then run without git credentials and without the
   * pull request tool, as with an older runner.
   */
  private async startTools(): Promise<void> {
    const { tools } = this;
    let hasBundle = true;
    try {
      await access(tools.toolsPath);
    } catch {
      hasBundle = false;
      this.log.error('The tools bundle is missing; git gets no credential', {
        toolsPath: tools.toolsPath,
      });
    }
    try {
      await installPullRequestCommand(tools);
      await installToolCommand(tools, SUBMIT_REVIEW_TOOL_NAME, 'submit-review');
      await installToolCommand(tools, MERGE_TOOL_NAME, 'merge');
      await installToolCommand(tools, WORKER_REPORT_COMMAND, 'report');
      await installToolCommand(tools, PROJECT_MEMORY_COMMAND, 'memory');
      await installToolCommand(tools, CONTEXT_COMMAND, 'context');
      await installToolCommand(tools, 'gh', 'gh');
      await installToolCommand(tools, 'glab', 'glab');
      this.toolServer = await ToolServer.listen(
        tools.socketPath,
        (request, progress, signal) => this.handleTool(request, progress, signal),
        this.log,
      );
    } catch (error) {
      this.log.error('Could not start the tool socket', { error: errorMessage(error) });
    }
    if (hasBundle && this.toolServer !== null) {
      try {
        await installToolCommand(tools, ARTIFACT_TOOL_NAME, 'artifact');
        this.artifactToolReady = true;
      } catch (error) {
        this.log.error('Could not install the artifact command', { error: errorMessage(error) });
      }
      try {
        await installToolCommand(tools, WORKER_COMMAND_NAME, WORKER_COMMAND_NAME);
        this.orchestratorToolsReady = true;
      } catch (error) {
        this.log.error('Could not install the worker command', { error: errorMessage(error) });
      }
    }
  }

  /**
   * Answers a tool request for a session this runner runs.
   *
   * @param request - The validated request.
   * @param progress - Sends a progress line to the tool.
   * @param signal - Aborted when the tool leaves the socket.
   * @returns What the tool prints.
   */
  private async handleTool(
    request: ParsedToolRequest,
    progress: (event: ToolProgress['progress']) => void,
    signal: AbortSignal,
  ): Promise<ToolResponse> {
    const runtime = this.sessions.get(request.sessionId);
    const usable =
      runtime !== undefined && this.isCurrent(request.sessionId, runtime) && !runtime.storageFailed;
    if (request.tool === 'git-credential') {
      if (!usable) return { exitCode: 0, stdout: '', stderr: '' };
      return runtime.gitCredential(
        request.action,
        request.input,
        request.repositoryId,
        request.cli,
      );
    }
    if (request.tool === 'orchestrator') {
      const { requestId, sessionId } = request;
      if (!usable || runtime.store.state.session.role !== 'orchestrator') {
        return commandAnswer(
          requestId,
          toolError('forbidden', "Only the project's orchestrator session can manage workers."),
        );
      }
      if (!this.orchestratorToolsReady || !this.welcomed) {
        return commandAnswer(
          requestId,
          toolError(
            'server_unavailable',
            'The orchestrator tools have no server connection. Retry with the same request ID.',
          ),
        );
      }
      const parsed = validateRequest(sessionId, requestId, request.request);
      if (!parsed.success) {
        const issues = parsed.error.issues.map(
          ({ path, message }) => `${path.join('.')}: ${message}`,
        );
        return commandAnswer(requestId, toolError('invalid_request', issues.join('\n')));
      }
      const result = await runtime.orchestratorTool(
        parsed.data,
        (message) =>
          this.orchestratorRequests.request(message, (frame) => this.welcomed && this.send(frame)),
        () => {
          progress('permission');
        },
        signal,
      );
      return commandAnswer(requestId, result);
    }
    if (!usable) return { exitCode: 1, stdout: '', stderr: 'Unknown session\n' };
    if (request.tool === 'artifact') {
      if (this.stopping || !this.artifactToolReady) {
        return {
          exitCode: 1,
          stdout: '',
          stderr: 'The artifact command is unavailable. Reopen the session before retrying.\n',
        };
      }
      return runtime.saveArtifact(this.artifactUploads, request.path, signal);
    }
    if (request.tool === 'submit-review') return runtime.submitReview(request.document);
    if (request.tool === 'report') return runtime.recordWorkerReport(request.report);
    if (request.tool === 'memory') {
      const { serverUrl, runnerToken } = this.options.config;
      return runMemoryTool(
        { serverUrl: serverHttpUrl(serverUrl), token: runnerToken },
        request.sessionId,
        request.request,
        signal,
      );
    }
    if (request.tool === 'context') {
      const { serverUrl, runnerToken } = this.options.config;
      return runContextTool(
        { serverUrl: serverHttpUrl(serverUrl), token: runnerToken },
        request.sessionId,
        request.request,
        signal,
      );
    }
    if (request.tool === 'resources') {
      const { serverUrl, runnerToken } = this.options.config;
      return runResourceTool(
        { serverUrl: serverHttpUrl(serverUrl), token: runnerToken },
        request.sessionId,
        request.input,
        signal,
      );
    }
    if (request.tool === 'browser') return this.browsers.handleTool(request.sessionId, request);
    if (request.tool === 'merge') {
      const { serverUrl, runnerToken } = this.options.config;
      return runMergeTool(
        { serverUrl: serverHttpUrl(serverUrl), token: runnerToken },
        request.sessionId,
        {
          ...(request.method === undefined ? {} : { method: request.method }),
          ...(request.expectedHeadSha === undefined
            ? {}
            : { expectedHeadSha: request.expectedHeadSha }),
        },
        signal,
      );
    }
    return runtime.requestPullRequest(request, () => {
      progress('recorded');
    });
  }

  /** Git dependencies of every session runtime. */
  private get gitDeps(): SessionGitDeps {
    const { config, git } = this.options;
    return {
      tools: this.tools,
      serverUrl: serverHttpUrl(config.serverUrl),
      runnerToken: config.runnerToken,
      ...(git?.pullRequestTimeoutMs === undefined
        ? {}
        : { pullRequestTimeoutMs: git.pullRequestTimeoutMs }),
      ...(git?.fetch === undefined ? {} : { fetch: git.fetch }),
    };
  }

  /**
   * Creates the runtime of a session.
   *
   * @param store - The session's buffer.
   * @returns The runtime (not started).
   */
  private createRuntime(store: SessionStore): SessionRuntime {
    const runtime = new SessionRuntime({
      store,
      // Leave space for the seq, type and timestamp of the serialised event.
      eventPayloadBytes: Math.min(
        (this.options.config.chunkMaxBytes ?? DEFAULT_CHUNK_MAX_BYTES) - 512,
        MAX_EVENT_PAYLOAD_CHARS,
      ),
      dataDir: this.options.config.dataDir,
      serializeWorkspace: (prepare) => {
        const result = this.workspacePreparation.then(prepare);
        this.workspacePreparation = result.then(
          () => undefined,
          () => undefined,
        );
        return result;
      },
      driverFactory:
        store.state.session.agentExecutionMode !== 'agent_host'
          ? this.driverFactory
          : (id) => {
              if (id !== 'fake' && id !== 'claude-code') {
                throw new FatalDriverError(
                  `Agent ${id} is unsupported in agent_host mode`,
                  'driver_unavailable',
                );
              }
              return new HostedSandboxDriver(id, this.options.config.dataDir, this.hosted);
            },
      driverOptions: {
        fakeSpeed: this.options.config.fakeSpeed,
        dataDir: this.options.config.dataDir,
        ...(this.options.config.agentHome === undefined
          ? {}
          : { agentHome: this.options.config.agentHome }),
      },
      wakeAttemptId:
        this.options.config.wakeSessionId === undefined ||
        this.options.config.wakeSessionId === store.sessionId
          ? this.options.config.wakeAttemptId
          : undefined,
      agentDeadlines: this.options.config,
      log: this.log.child({ sessionId: store.sessionId }),
      onEvent: (sessionId) => {
        this.queueFlush(sessionId);
      },
      onStorageFailed: (sessionId) => {
        this.onStorageFailed(sessionId);
      },
      git: this.gitDeps,
      attachmentDownloads: this.attachmentDownloads,
      environmentEndpoint: {
        serverUrl: serverHttpUrl(this.options.config.serverUrl),
        runnerToken: this.options.config.runnerToken,
      },
      checkTurnAdmission: () => this.turnAdmission,
      workerUpdatesEnabled: () => this.workerUpdates,
      agentCredentialKey: this.agentCredentialKey,
      browser: this.browsers.hooksFor(store.sessionId, this.toolServer !== null),
      resourceInstructions: this.toolServer === null ? undefined : RESOURCE_TOOL_HELP,
      workerToolAvailable: this.orchestratorToolsReady,
    });
    this.browsers.bind(store.sessionId, runtime.browserPort());
    return runtime;
  }

  /**
   * Schedules a reload after a session's storage failed, or after a reload
   * itself failed. The delay doubles while failures keep coming (a reloaded
   * runtime that fails again on a full disk, a load that fails), and starts
   * again from the initial delay after a quiet period of twice the maximum
   * delay. One counter covers both kinds of failure.
   *
   * @param sessionId - Session id.
   */
  private onStorageFailed(sessionId: string): void {
    if (this.stopping || !this.sessions.has(sessionId)) return;
    const now = Date.now();
    const quietMs = 2 * (this.options.storageRetry?.maxDelayMs ?? 60_000);
    const previous = this.storageFailures.get(sessionId);
    const attempt =
      previous !== undefined && now - previous.at < quietMs ? previous.attempt + 1 : 0;
    this.storageFailures.set(sessionId, { attempt, at: now });
    this.scheduleReload(sessionId, attempt);
  }

  /**
   * Reloads a session whose storage failed, the way a new runner process
   * would: closes the halted runtime, loads the buffer from disk (the store
   * repaired it), starts a new runtime (which closes an interrupted turn and
   * resumes queued prompts), then reconnects so the server resends the
   * commands it has not seen acked. Retries with backoff while loading fails.
   *
   * @param sessionId - Session id.
   * @param attempt - Number of failed reloads so far.
   */
  private scheduleReload(sessionId: string, attempt: number): void {
    if (this.stopping || this.reloads.has(sessionId)) return;
    const initial = this.options.storageRetry?.initialDelayMs ?? 1_000;
    const max = this.options.storageRetry?.maxDelayMs ?? 60_000;
    const delayMs = Math.min(max, initial * 2 ** attempt);
    this.log.warn('Reloading a session after a storage failure', { sessionId, delayMs, attempt });
    const timer = setTimeout(() => {
      this.commands = this.commands
        .then(async () => {
          this.reloads.delete(sessionId);
          await this.reload(sessionId);
        })
        .catch((error: unknown) => {
          if (error instanceof LostSessionBufferError) {
            this.lostBuffers.add(sessionId);
            this.connection?.reconnect();
            return;
          }
          this.log.error('Could not reload the session', {
            sessionId,
            error: errorMessage(error),
          });
          this.onStorageFailed(sessionId);
        });
    }, delayMs);
    this.reloads.set(sessionId, timer);
  }

  /**
   * Tells whether a runtime is still the session's and the runner is not stopping.
   *
   * @param sessionId - Session id.
   * @param runtime - The runtime.
   * @returns True when the runtime is still in use.
   */
  private isCurrent(sessionId: string, runtime: SessionRuntime): boolean {
    return !this.stopping && this.sessions.get(sessionId) === runtime;
  }

  /**
   * One reload attempt; see {@link Runner.scheduleReload}. Runs on the
   * command queue, so no command of the session is handled meanwhile.
   *
   * @param sessionId - Session id.
   * @throws Error when the buffer cannot be loaded or the session restarted.
   */
  private async reload(sessionId: string): Promise<void> {
    const old = this.sessions.get(sessionId);
    if (old === undefined || !this.isCurrent(sessionId, old)) return;
    await old.halt();
    // Not saved: after a failure the in-memory state may disagree with the
    // event log; the last state saved successfully is the consistent one.
    await old.store.close({ save: false });
    const store = await SessionStore.load(
      old.store.dir,
      this.log,
      this.options.config.eventLogMaxBytes,
    );
    if (!this.isCurrent(sessionId, old)) {
      // Closed (and being deleted) meanwhile: write nothing into it.
      await store.close({ save: false });
      return;
    }
    // A halted store can still receive a valid ack even when it cannot save state.
    store.ack(old.store.state.ackedSeq);
    const runtime = this.createRuntime(store);
    this.sessions.set(sessionId, runtime);
    const cursor = this.cursors.get(sessionId);
    if (cursor !== undefined) cursor.offset = store.replayOffset(cursor.seq);
    await runtime.start();
    // Failed again while starting: its own failure scheduled the next reload.
    if (runtime.storageFailed) return;
    this.log.info('Session reloaded after a storage failure', { sessionId });
    // Reconnecting drops the socket every session shares: only when the
    // server must resend something this session dropped.
    if (this.resendNeeded.delete(sessionId)) this.connection?.reconnect();
    else this.queueFlush(sessionId);
  }

  /** New socket: forget what was sent on the previous one and say hello. */
  private async onOpen(): Promise<void> {
    const epoch = ++this.epoch;
    this.welcomed = false;
    this.cursors.clear();
    this.pendingFlushes.clear();
    this.browsers.connectionClosed();
    const workspaces = await recoveryWorkspaces(this.options.config.dataDir);
    if (this.epoch !== epoch || this.stopping) return;
    this.send({
      type: 'hello',
      protocolVersion: PROTOCOL_VERSION,
      sandboxId: this.options.config.sandboxId,
      runnerVersion: RUNNER_VERSION,
      capabilities: this.capabilities,
      recoveryWorkspaces: workspaces,
      sessions: [...this.sessions.values()]
        .filter((runtime) => !this.lostBuffers.has(runtime.sessionId))
        .map((runtime) => ({ sessionId: runtime.sessionId, lastSeq: runtime.store.lastSeq })),
    });
  }

  /**
   * Dispatches a server message.
   *
   * @param message - The validated message.
   */
  private onMessage(message: ServerMessage): void {
    switch (message.type) {
      case 'welcome':
        void this.onWelcome(message, this.epoch).catch((error: unknown) => {
          this.log.error('Could not process welcome', { error: errorMessage(error) });
        });
        return;
      case 'ack':
        this.sessions.get(message.sessionId)?.store.ack(message.upToSeq);
        return;
      case 'command':
        this.enqueueCommand(message.command, this.epoch);
        return;
      case 'command.settled':
        this.enqueueSettlement(message.sessionId, message.commandIds, this.epoch);
        return;
      case 'agent_host.sandbox_reply':
        this.hosted.receive(message);
        return;
      case 'agent_host.host_reply':
        return;
      case 'workspace.request':
        void this.inspectWorkspace(message, this.epoch);
        return;
      case 'orchestrator.response':
        this.orchestratorRequests.receive(message);
        return;
      case 'browser.request':
        this.answerBrowser(message, this.epoch).catch((error: unknown) => {
          this.log.error('Could not answer a browser request', { error: errorMessage(error) });
        });
        return;
      case 'preview.open':
      case 'preview.ack':
      case 'preview.data':
      case 'preview.end':
      case 'preview.abort':
        if (this.welcomed) this.preview.receive(message);
        return;
      case 'session.closed':
        void this.closeSession(message.sessionId, message.reason);
        return;
      case 'error':
        this.log.warn('Server reported an error', { code: message.code, message: message.message });
        return;
    }
  }

  /**
   * Answers an ephemeral workspace request on the socket that received it.
   *
   * @param message - The workspace request.
   * @param epoch - Connection epoch at receipt.
   */
  private async inspectWorkspace(message: WorkspaceRequestMessage, epoch: number): Promise<void> {
    const { requestId, sessionId, request } = message;
    const runtime = this.sessions.get(sessionId);
    const state = runtime?.store.state;
    const workdir =
      runtime && state?.attached && !state.detached && !runtime.storageFailed
        ? state.session.workdir
        : null;
    const release = runtime?.beginLiveRequest();
    const result =
      release === null
        ? ({
            status: 'error',
            error: { code: 'runner_unavailable', message: 'Sandbox is sleeping' },
          } as const)
        : await workspaceRpc(this.options.config.dataDir, workdir, request).finally(release);
    if (epoch !== this.epoch || this.stopping) return;
    if (
      runtime &&
      (!this.isCurrent(sessionId, runtime) || state?.detached || runtime.storageFailed)
    ) {
      this.send({
        type: 'workspace.response',
        requestId,
        sessionId,
        result: {
          status: 'error',
          error: { code: 'workspace_unavailable', message: 'Session workspace is unavailable' },
        },
      });
      return;
    }
    this.send({ type: 'workspace.response', requestId, sessionId, result });
  }

  /**
   * Answers a browser request (a user's command, or the start or stop of the
   * frame stream) on the socket that received it. Like a workspace request it
   * is not a command: nothing is persisted, and a request whose connection
   * closed gets no answer.
   *
   * @param message - The browser request.
   * @param epoch - Connection epoch at receipt.
   */
  private async answerBrowser(message: BrowserRequestMessage, epoch: number): Promise<void> {
    const release = this.sessions.get(message.sessionId)?.beginLiveRequest();
    const result =
      release === null
        ? ({
            status: 'error',
            error: { code: 'runner_unavailable', message: 'Sandbox is sleeping' },
          } as const)
        : await this.browsers.handle(message).finally(release);
    if (epoch !== this.epoch || this.stopping) return;
    const { requestId, sessionId } = message;
    this.send({ type: 'browser.response', requestId, sessionId, result });
  }

  /**
   * Applies `welcome`: drops closed sessions, aligns each session's acked seq
   * with what the server stored, then resends everything after it.
   *
   * @param message - The welcome message.
   * @param epoch - Connection epoch it arrived on.
   */
  private async onWelcome(
    message: Extract<ServerMessage, { type: 'welcome' }>,
    epoch: number,
  ): Promise<void> {
    if (!isCompatibleProtocol(message.protocolVersion)) {
      this.log.error('Server speaks another protocol version', {
        server: message.protocolVersion,
        runner: PROTOCOL_VERSION,
      });
    }
    this.turnAdmission = message.turnAdmission === true;
    this.workerUpdates = message.workerUpdates === true;
    if (message.resourceUsage === true && !this.stopping) this.resourceUsage.start();
    else this.resourceUsage.stop();
    for (const sessionId of message.closed)
      void this.closeSession(sessionId, 'closed by the server');
    const acked = new Map(message.acked.map((entry) => [entry.sessionId, entry.lastSeq]));
    for (const runtime of this.sessions.values()) {
      const { store } = runtime;
      // A session the server reset will receive a replacement attach.
      const serverSeq = acked.get(store.sessionId) ?? store.state.ackedSeq;
      if (this.lostBuffers.has(store.sessionId) || serverSeq > store.lastSeq) continue;
      if (serverSeq < store.state.ackedSeq) {
        this.log.warn('Server holds fewer events than it acknowledged; resending from disk', {
          sessionId: store.sessionId,
          serverSeq,
          ackedSeq: store.state.ackedSeq,
        });
        try {
          await store.rewindAck(serverSeq);
        } catch (error) {
          if (error instanceof CompactedHistoryError) {
            this.log.error('Session halted: database restore predates its runner checkpoint', {
              sessionId: store.sessionId,
              serverSeq,
              error: error.message,
            });
            void runtime.halt().catch((cause: unknown) => {
              this.log.error('Could not halt session', {
                sessionId: store.sessionId,
                error: errorMessage(cause),
              });
            });
            if (epoch !== this.epoch) return;
            continue;
          }
          // One session must not stop the others. Treated as a storage
          // failure of that session: it is reloaded from disk, then resent
          // on a new connection.
          this.log.error('Could not rewind a session; it is resent after its reload', {
            sessionId: store.sessionId,
            error: errorMessage(error),
          });
          this.resendNeeded.add(store.sessionId);
          // A runtime that already failed has a reload pending or running,
          // which consumes the mark; scheduling another could reload (and
          // interrupt) the healthy runtime that reload is about to start.
          if (!runtime.storageFailed) runtime.reportStorageFailure(error);
          if (epoch !== this.epoch) return;
          continue;
        }
        if (epoch !== this.epoch) return;
      } else {
        store.ack(serverSeq);
      }
      const current = this.sessions.get(store.sessionId);
      if (current !== undefined) {
        this.cursors.set(store.sessionId, {
          seq: serverSeq,
          offset: current.store.replayOffset(serverSeq),
        });
      }
    }
    this.welcomed = true;
    if (this.workerUpdates) {
      for (const runtime of this.sessions.values()) void runtime.publishWorkerActivity();
    }
    if (message.preview === true) this.previewPorts.start();
    this.log.info('Welcomed by the server', { sessions: this.sessions.size });
    if (message.commandReceipts) this.reconcileReceipts(epoch);
    for (const sessionId of this.sessions.keys()) this.queueFlush(sessionId);
  }

  private reconcileReceipts(epoch: number): void {
    for (const { store } of this.sessions.values()) {
      const ids = store.state.processedCommandIds;
      for (let offset = 0; offset < ids.length; offset += MAX_COMMAND_RECEIPTS_PER_FRAME) {
        if (epoch !== this.epoch) return;
        this.send({
          type: 'command.receipts',
          commandIds: ids.slice(offset, offset + MAX_COMMAND_RECEIPTS_PER_FRAME),
        });
      }
    }
  }

  /**
   * Schedules a session to send its durable events when the socket has room.
   *
   * @param sessionId - Session id.
   */
  private queueFlush(sessionId: string): void {
    if (!this.welcomed || !this.cursors.has(sessionId) || this.stopping) return;
    this.pendingFlushes.add(sessionId);
    this.startFlush();
  }

  /** Starts at most one flush, including across socket replacements. */
  private startFlush(): void {
    if (
      this.flushTask !== null ||
      this.pendingFlushes.size === 0 ||
      this.stopping ||
      !this.welcomed ||
      this.connection?.isOpen !== true
    )
      return;
    this.flushTask = this.flush(this.epoch).finally(() => {
      this.flushTask = null;
      this.startFlush();
    });
  }

  /**
   * Takes one page per session in turn. All chunks of an event go out before
   * the sender can start another event, since the server assembles one at a time.
   *
   * @param epoch - Socket that is allowed to send these events.
   */
  private async flush(epoch: number): Promise<void> {
    while (this.welcomed && this.connection?.isOpen && !this.stopping && epoch === this.epoch) {
      const sessionId = this.pendingFlushes.values().next().value;
      if (sessionId === undefined) return;
      this.pendingFlushes.delete(sessionId);
      const runtime = this.sessions.get(sessionId);
      const cursor = this.cursors.get(sessionId);
      if (runtime === undefined || cursor === undefined || cursor.offset >= runtime.store.logEnd) {
        continue;
      }
      try {
        await this.flushPage(runtime, cursor, epoch);
      } catch (error) {
        if (epoch === this.epoch && this.isCurrent(sessionId, runtime) && !runtime.storageFailed) {
          this.log.error('Could not send a page of events; it is resent after reload', {
            sessionId,
            error: errorMessage(error),
          });
          this.resendNeeded.add(sessionId);
          runtime.reportStorageFailure(error);
        }
      }
    }
  }

  /**
   * Reads and sends one log page. Advances the cursor only when the whole
   * page is sent. On reconnect the server's committed ack is authoritative.
   *
   * @param runtime - Session whose events to send.
   * @param cursor - Replay position on the current socket.
   * @param epoch - Socket that is allowed to send these events.
   */
  private async flushPage(
    runtime: SessionRuntime,
    cursor: ReplayCursor,
    epoch: number,
  ): Promise<void> {
    if (!(await this.waitForEventCapacity(runtime, epoch)) || !this.canFlush(runtime, epoch))
      return;
    const { store, sessionId } = runtime;
    const page = await store.readPage(cursor.offset, this.log.child({ sessionId }));
    if (!this.canFlush(runtime, epoch) || page.nextOffset === cursor.offset) return;
    // Chunks carry a slice of serialized JSON. Redact the event before splitting it (F07).
    const pending = page.events
      .filter((event) => event.seq > cursor.seq)
      .map((event) => ({
        ...event,
        payload: secrets.redactEventPayload(event.type, event.payload),
      })) as SessionEvent[];
    for (const frame of workerEventFrames(sessionId, pending)) {
      // Keep sequenced updates on disk until a server that can store them reconnects.
      if (frame.type === 'worker.update' && !this.workerUpdates) return;
      if (
        !(await this.waitForEventCapacity(runtime, epoch)) ||
        !this.canFlush(runtime, epoch) ||
        !this.send(frame)
      )
        return;
    }
    cursor.seq = pending.at(-1)?.seq ?? cursor.seq;
    cursor.offset = page.nextOffset;
    store.rememberReplayOffset(cursor.seq, cursor.offset);
    if (cursor.offset < store.logEnd) this.pendingFlushes.add(sessionId);
  }

  /**
   * Checks that a read belongs to the current session and open, welcomed socket.
   *
   * @param runtime - Session whose events to send.
   * @param epoch - Socket that started the read.
   * @returns True when sending is still allowed.
   */
  private canFlush(runtime: SessionRuntime, epoch: number): boolean {
    return (
      epoch === this.epoch &&
      this.welcomed &&
      this.connection?.isOpen === true &&
      this.isCurrent(runtime.sessionId, runtime)
    );
  }

  /**
   * Waits for WebSocket write capacity. `ws` exposes the buffered amount
   * without a public drain event, so only a backed-up sender polls.
   *
   * @param runtime - Session whose events to send.
   * @param epoch - Socket to wait on.
   * @returns True if the same session and socket can continue sending.
   */
  private async waitForEventCapacity(runtime: SessionRuntime, epoch: number): Promise<boolean> {
    while (this.canFlush(runtime, epoch)) {
      if (this.connection?.canSendEvents) return true;
      await delay(EVENT_BUFFER_POLL_MS);
    }
    return false;
  }

  /**
   * Queues a command; commands are handled one at a time so that, for
   * example, a prompt never races the attach that creates its session.
   *
   * @param command - The command.
   * @param epoch - Connection epoch at receipt.
   */
  private enqueueCommand(command: RunnerCommand, epoch: number): void {
    this.commands = this.commands
      .then(() => {
        if (epoch === this.epoch) return this.handleCommand(command, epoch);
      })
      .catch((error: unknown) => {
        // Not acked: the server resends it on the next connection.
        this.log.error('Command failed', {
          commandId: command.commandId,
          kind: command.kind,
          error: errorMessage(error),
        });
      });
  }

  private enqueueSettlement(sessionId: string, commandIds: string[], epoch: number): void {
    // A redelivery already queued on this connection must see the receipt.
    this.commands = this.commands.then(async () => {
      if (epoch !== this.epoch || this.stopping) return;
      const runtime = this.sessions.get(sessionId);
      if (runtime === undefined || runtime.storageFailed) return;
      try {
        await runtime.store.settleCommands(commandIds);
      } catch (error) {
        runtime.reportStorageFailure(error);
      }
    });
  }

  /**
   * Handles one command: ack-only for an id already processed, reject for an
   * unknown session, otherwise persist, ack and act.
   *
   * @param command - The command.
   * @param epoch - Connection epoch at receipt.
   */
  private async handleCommand(command: RunnerCommand, epoch: number): Promise<void> {
    if (this.stopping) return;
    const { commandId, sessionId } = command;
    const ack = (): void => {
      if (epoch === this.epoch) this.send({ type: 'command.ack', commandId });
    };
    const reject = (message: string): void => {
      this.log.warn('Rejecting command', { commandId, kind: command.kind, message });
      if (epoch === this.epoch) this.send({ type: 'command.reject', commandId, message });
    };
    const runtime = this.sessions.get(sessionId);

    if (command.kind === 'session.attach') {
      if (runtime?.store.hasCommand(commandId) && !this.lostBuffers.has(sessionId)) {
        ack();
        return;
      }
      if (runtime !== undefined && !command.recovery) {
        reject('Session is already attached');
        return;
      }
      const workdir = command.recovery
        ? await recoverWorkspace(
            this.options.config.dataDir,
            sessionId,
            (command.repositories?.length ?? 0) > 1
              ? command.repositories?.map(({ folderName }) => folderName)
              : undefined,
          )
        : null;
      if (command.recovery && workdir === null) {
        // Reconcile again without claiming this workspace survived.
        this.connection?.reconnect();
        return;
      }
      if (runtime !== undefined) await this.closeSession(sessionId, 'replacing lost buffer');
      const store = await SessionStore.create(this.root, {
        sessionId,
        nextSeq: command.nextSeq,
        ...(command.handoffPauseId === undefined ? {} : { handoffPauseId: command.handoffPauseId }),
        session: {
          name: command.name,
          driver: command.driver,
          agentExecutionMode: command.agentExecutionMode,
          repoUrl: command.repoUrl,
          ...(command.repositories === undefined ? {} : { repositories: command.repositories }),
          ...(command.sharedWorkspace ? { sharedWorkspace: true as const } : {}),
          workdir,
          ...(command.recovery ? { recoveredWorkspace: true as const } : {}),
          model: command.model,
          effort: command.effort,
          approvalMode: command.approvalMode,
          ...(command.agentOptions === undefined
            ? {}
            : { agentOptions: normalizeAgentOptions(command.agentOptions) }),
          ...(command.branch === undefined ? {} : { branch: command.branch }),
          ...(command.requireBranch === undefined ? {} : { requireBranch: command.requireBranch }),
          ...(command.baseBranch === undefined ? {} : { baseBranch: command.baseBranch }),
          ...(command.role === 'orchestrator' && command.conversationContext !== undefined
            ? { conversationContext: command.conversationContext }
            : {}),
          ...(command.role === undefined ? {} : { role: command.role }),
          agentInstructions: command.agentInstructions,
          ...(command.agentMerges === undefined ? {} : { agentMerges: command.agentMerges }),
          ...(command.scripts === undefined ? {} : { scripts: command.scripts }),
        },
        commandId,
        ...(command.recovery &&
        command.recoveryBranch !== undefined &&
        command.recoveryBranch.branch === command.branch
          ? { recoveryBranch: command.recoveryBranch }
          : {}),
        maxLogBytes: this.options.config.eventLogMaxBytes,
        log: this.log,
      });
      const created = this.createRuntime(store);
      this.lostBuffers.delete(sessionId);
      this.sessions.set(sessionId, created);
      if (this.welcomed) this.cursors.set(sessionId, { seq: store.lastSeq, offset: store.logEnd });
      ack();
      this.log.info('Session attached', { sessionId, driver: command.driver });
      await created.start();
      return;
    }

    if (command.kind === 'sandbox.sleep') {
      const members = [...new Set(command.sessionIds ?? [sessionId])].map((id) =>
        this.sessions.get(id),
      );
      const remaining = members.filter((member) => !member?.store.hasCommand(commandId));
      const ready = remaining.filter((member) => member !== undefined);
      if (ready.length !== remaining.length || ready.some((member) => !member.canSleep())) {
        // A storage failure can interrupt a barrier after some runtimes committed.
        // Leave the command pending so a recovered runtime can finish that barrier.
        if (remaining.length === members.length)
          reject('A session still has active work or is unavailable');
        return;
      }
      // Every runtime enters quiescing synchronously before any one can yield to a new turn.
      await Promise.all(ready.map((member) => member.sleep(commandId)));
      ack();
      return;
    }

    if (runtime === undefined) {
      reject('Unknown session');
      return;
    }
    if (runtime.store.hasCommand(commandId)) {
      ack();
      return;
    }
    if (runtime.storageFailed) {
      // Not acked; the server resends it on the connection after the reload.
      this.resendNeeded.add(sessionId);
      return;
    }
    try {
      await runtime.handleCommand(command, { ack, reject });
    } catch (error) {
      // Not acked. Used only if the session is then reloaded (a storage
      // failure); otherwise the next connection resends it anyway.
      this.resendNeeded.add(sessionId);
      throw error;
    }
  }

  /**
   * Forgets a session the server will not accept events for anymore: stops
   * its driver and turn, stops sending its events and deletes its buffer.
   *
   * @param sessionId - Session id.
   * @param reason - Reason given by the server, logged.
   */
  private closeSession(sessionId: string, reason: string): Promise<void> | undefined {
    const runtime = this.sessions.get(sessionId);
    if (runtime === undefined) return;
    this.sessions.delete(sessionId);
    this.lostBuffers.delete(sessionId);
    this.cursors.delete(sessionId);
    this.pendingFlushes.delete(sessionId);
    this.storageFailures.delete(sessionId);
    this.resendNeeded.delete(sessionId);
    const reload = this.reloads.get(sessionId);
    if (reload !== undefined) clearTimeout(reload);
    this.reloads.delete(sessionId);
    this.browsers.forget(sessionId);
    this.preview.closeSession(sessionId);
    this.log.info('Session closed by the server', { sessionId, reason });
    const teardown = runtime
      .halt()
      .then(() => runtime.store.destroy())
      .catch((error: unknown) => {
        this.log.error('Could not clean up a closed session', {
          sessionId,
          error: errorMessage(error),
        });
      })
      .finally(() => this.closing.delete(teardown));
    this.closing.add(teardown);
    return teardown;
  }

  /**
   * Sends a message on the current socket, if any.
   *
   * @param message - The message.
   * @returns False when not connected.
   */
  private send(message: RunnerMessage): boolean {
    return this.connection?.send(message) ?? false;
  }
}
