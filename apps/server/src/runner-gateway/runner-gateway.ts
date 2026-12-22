import { AllowedHosts } from '../common/allowed-hosts.js';
import { isOwnOrigin } from '../common/request-origin.js';
import { randomUUID } from 'node:crypto';
import { type IncomingMessage, type Server, STATUS_CODES } from 'node:http';
import type { Server as HttpsServer } from 'node:https';
import type { Duplex } from 'node:stream';
import { TLSSocket } from 'node:tls';
import { Inject, Injectable } from '@nestjs/common';
import { SpanKind, trace } from '@opentelemetry/api';
import {
  AGENT_HOST_CAPABILITY,
  AGENT_HOST_WS_PATH,
  EventChunkAssembler,
  isAutoFixSource,
  isCompatibleProtocol,
  MAX_FRAME_BYTES,
  isTerminalSessionStatus,
  parseRunnerMessage,
  PROTOCOL_VERSION,
  RUNNER_WS_PATH,
  RUNNER_AUTH_HTTP_STATUS,
  RUNNER_CAPABILITIES,
  SHARED_SANDBOX_CAPABILITY,
  TERMINAL_SESSION_STATUSES,
  SESSION_RECOVERY_CAPABILITY,
  type RunnerAuthError,
  type RunnerAuthErrorCode,
  type RunnerCapability,
  type RunnerCommand,
  type RunnerMessage,
  type ServerMessage,
  type SessionEvent,
  type WorkspaceRequest,
  type WorkspaceRpcResult,
} from '@app/protocol';
import { type WebSocket, WebSocketServer } from 'ws';
import { AgentCredentialsService } from '../agent-credentials/agent-credentials.service.js';
import { EVENT_BUS, type EventBus } from '../bus/event-bus.js';
import { JsonLogger, LOGGER } from '../common/logger.js';
import { secrets } from '../common/secrets.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DATABASE, type Db } from '../db/database.js';
import { EventLogService } from '../events/event-log.service.js';
import { JobsService } from '../jobs/jobs.service.js';
import { Metrics } from '../observability/metrics.js';
import { inSpan } from '../observability/tracing.js';
import { OrchestratorChannel } from '../orchestrator/orchestrator-channel.js';
import { isOrchestratorPromptSource } from '../orchestrator/orchestrator-prompts.js';
import { OrchestratorToolsService } from '../orchestrator/orchestrator-tools.service.js';
import { ProjectSettingsService } from '../project-settings/project-settings.service.js';
import { ServerInstances } from '../instances/server-instances.service.js';
import {
  checkRunnerGrant,
  type RunnerGrant,
  type RunnerGrantRefusal,
} from '../sandboxes/runner-tokens.js';
import { SandboxesService } from '../sandboxes/sandboxes.service.js';
import { ReviewsService } from '../reviews/reviews.service.js';
import { CommandsService } from '../sessions/commands.service.js';
import { AgentHostGateway } from './agent-host-gateway.js';
import { AgentHostMailbox } from './agent-host-mailbox.js';
import { InboundBudget, type InboundHold } from './inbound-budget.js';
import { recordSandboxUsage } from '../sandboxes/admin-sandboxes-usage.js';
import { recoverSessions } from './recover-sessions.js';
import type { RunnerLink, RunnerLinkListener } from './runner-link.js';
import { WorkspaceRequests } from './workspace-requests.js';

/** The server pings every runner this often. */
const PING_INTERVAL_MS = 15_000;
/** A runner silent for this long is considered gone. */
const DEAD_AFTER_MS = 45_000;
/** A runner must send `hello` within this delay after connecting. */
const HELLO_TIMEOUT_MS = 10_000;
const COMMAND_POLL_MS = 2_000;
const COMMAND_ACK_TIMEOUT_MS = 10_000;

/** What a runner is told when its token is refused. */
const REFUSAL_MESSAGES: Readonly<Record<RunnerAuthErrorCode, string>> = {
  unauthorized: 'The sandbox no longer accepts runners',
  token_superseded: 'The runner token belongs to an earlier generation of its sandbox',
  insufficient_scope: 'The runner token lacks the events scope',
};

/** A text frame received from a runner and not handled yet. */
interface HeldFrame {
  /** The frame; null once taken or dropped, so a waiting task does not keep it in memory. */
  raw: string | null;
  /** Its UTF-8 size as received, counted by the inbound budget. */
  bytes: number;
}

/** State of one runner connection. Connection-scoped only: losing it loses nothing. */
interface Connection {
  sandboxId: string;
  /** Its own id, recorded on the sandbox row at its hello (`runner_connection_id`). */
  id: string;
  /**
   * What its token was issued for, checked again in Postgres for queued messages;
   * with {@link Connection.id} once its hello was recorded, so that a newer
   * connection on any server replaces it.
   */
  grant: RunnerGrant;
  socket: WebSocket;
  ready: boolean;
  capabilities: Set<string>;
  /** Sessions advertised in welcome or sent an attach on this connection. */
  attachedSessions: Set<string>;
  shared: boolean;
  workspace: WorkspaceRequests;
  /** Tool requests of orchestrator agents, served beside the message queue. */
  orchestrator: OrchestratorChannel;
  lastSeenAt: number;
  /** Last time liveness was written to the database. */
  lastPersistedAt: number;
  /** Time each still-pending command was sent on this connection. */
  sent: Map<string, number>;
  /** Whether a bus signal or poll already queued an outbox read. */
  deliveryQueued: boolean;
  /** Set when a newer connection of the same sandbox replaced this one: it may no longer write. */
  superseded: boolean;
  /** Messages are handled one at a time, in order. */
  queue: Promise<void>;
  /** Frames waiting in {@link queue}; dropped when the connection is retired. */
  inbox: Set<HeldFrame>;
  /** What this connection holds of the inbound budget (waiting frames and the one in progress). */
  held: InboundHold;
  /** Not read until the writes of the connections it replaced settle (see `gate`). */
  gated: boolean;
  /** Reassembles events sent as `event.chunk` parts. */
  chunks: EventChunkAssembler;
  /** UTF-8 bytes reserved by the current unfinished event. */
  chunkBytes: number;
  /** Last UTF-16 code unit, for a surrogate pair split across chunk boundaries. */
  lastChunkCodeUnit: number;
  /** This connection, for the module that adds its own messages (see `runner-link.ts`). */
  link: RunnerLink;
}

/**
 * WebSocket endpoint the runners dial into (`/api/runner`).
 *
 * @remarks
 * Runners always dial out, authenticated by their per-sandbox bearer token;
 * the server never opens connections to sandboxes nor execs into them. All
 * durable state is in Postgres: this class only holds open sockets.
 *
 * A token is bound to its sandbox's generation. Each queued message, command
 * delivery and liveness pass checks in Postgres that the sandbox is still
 * at that generation. Events, acknowledgements and each command sent check
 * it again with the tokens of that generation locked (`checkRunnerGrant`),
 * which the end of a sandbox waits for: a connection whose sandbox was
 * stopped or provisioned again, on any server instance, can no longer write
 * durable state or receive commands and is closed with `token_superseded`.
 *
 * Several servers: a runner holds one connection, to one server. Its hello
 * records that server and the connection's id on the sandbox row, under the
 * same token lock (`SandboxesService.runnerConnected`), so a connection it
 * replaced on another server writes nothing more and is closed (`replaced`),
 * at once on the `sandbox.runner` signal or at the next liveness pass.
 * Requests that need the runner reach that server: commands through the
 * outbox and the `sandbox.commands` signal, previews and the live browser
 * forwarded by the server that received them.
 * The preview relay periodically reauthorizes its active streams. Like
 * live browser frames, their transient traffic goes directly to listeners.
 */
@Injectable()
export class RunnerGateway {
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES });
  private readonly connections = new Map<string, Connection>();
  /**
   * Work in progress per sandbox, whatever connection started it (one
   * replaced, closed or still current): event ingests and `hello` writes,
   * and all a retired connection was still handling. `hello` waits for it
   * (F10), and a new connection is not read until it settles (`gate`).
   */
  private readonly writes = new Map<string, Set<Promise<unknown>>>();
  private chunkBytes = 0;
  /** Runner frames received and not handled yet, across connections (SEC-02). */
  private readonly inbound: InboundBudget;
  private readonly agentHostMailbox: AgentHostMailbox;
  private readonly agentHostGateway: AgentHostGateway;
  /** Connections not read until their frames, and all frames, fit the inbound budget again. */
  private readonly paused = new Set<Connection>();
  /** Sandboxes waiting for their writes to settle to read their gated connection: one wake-up each. */
  private readonly wakeups = new Set<string>();
  private readonly logger: JsonLogger;
  private pingTimer: NodeJS.Timeout | null = null;
  private commandTimer: NodeJS.Timeout | null = null;
  private readonly unsubscribe: (() => void)[] = [];
  /** Modules handling connection-scoped browser and preview traffic. */
  private readonly listeners = new Set<RunnerLinkListener>();

  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(EVENT_BUS) private readonly bus: EventBus,
    @Inject(SandboxesService) private readonly sandboxes: SandboxesService,
    @Inject(EventLogService) private readonly eventLog: EventLogService,
    @Inject(CommandsService) private readonly commands: CommandsService,
    @Inject(JobsService) private readonly jobs: JobsService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(LOGGER) logger: JsonLogger,
    @Inject(ReviewsService) private readonly reviews: ReviewsService,
    @Inject(OrchestratorToolsService) private readonly orchestratorTools: OrchestratorToolsService,
    @Inject(ProjectSettingsService) private readonly projectSettings: ProjectSettingsService,
    @Inject(Metrics) private readonly metrics: Metrics,
    @Inject(ServerInstances) servers: ServerInstances,
    @Inject(AllowedHosts) private readonly hosts: AllowedHosts,
    @Inject(AgentCredentialsService) credentials: AgentCredentialsService,
  ) {
    this.logger = logger.child('runner-gateway');
    servers.onRejoin(() => {
      void this.reassert();
    });
    this.inbound = new InboundBudget(config.runnerInbound);
    this.agentHostMailbox = new AgentHostMailbox(db, credentials);
    this.agentHostGateway = new AgentHostGateway(
      config.agentHost.token,
      this.agentHostMailbox,
      config.agentHost.claude,
    );
  }

  /**
   * Starts accepting runner connections and public browser upgrades.
   *
   * @param server - The public HTTP server Nest listens on.
   * @param tlsServer - The internal runner HTTPS listener, if enabled.
   */
  attach(server: Server, tlsServer: HttpsServer | null = null): void {
    const upgrade = (request: IncomingMessage, socket: Duplex, head: Buffer): void => {
      // The whole handler is caught: any failure (a URL that does not parse,
      // a database error during authentication) closes this socket only.
      this.handleUpgrade(request, socket, head, request.socket instanceof TLSSocket).catch(
        (error: unknown) => {
          this.logger.warn('runner upgrade failed', {
            error: error instanceof Error ? error.message : 'unknown error',
          });
          socket.destroy();
        },
      );
    };
    server.on('upgrade', upgrade);
    tlsServer?.on('upgrade', upgrade);
    this.unsubscribe.push(
      this.bus.subscribe('sandbox.commands', ({ sandboxId }) => {
        const connection = this.connections.get(sandboxId);
        if (connection !== undefined) this.queueDelivery(connection);
      }),
      this.bus.subscribe('sandbox.ended', ({ sandboxId }) => {
        const connection = this.connections.get(sandboxId);
        if (connection !== undefined) void this.revalidate([connection]);
      }),
      // A hello on any server: a connection of the same sandbox here is replaced.
      this.bus.subscribe('sandbox.runner', ({ sandboxId }) => {
        const connection = this.connections.get(sandboxId);
        if (connection?.grant.connectionId !== undefined) void this.revalidate([connection]);
      }),
    );
    this.commandTimer = setInterval(() => {
      for (const connection of this.connections.values()) this.queueDelivery(connection);
    }, COMMAND_POLL_MS);
    this.pingTimer = setInterval(() => {
      this.pingAll();
      this.agentHostGateway.ping();
      void this.agentHostMailbox.sweep().catch(() => {
        this.logger.warn('Agent host mailbox sweep failed');
      });
    }, PING_INTERVAL_MS);
  }

  /**
   * Registers the module told about what the gateway does not interpret
   * itself: `browser.response`, binary frames, connections coming and going,
   * and upgrades of other paths.
   *
   * @param listener - The module.
   */
  listen(listener: RunnerLinkListener): void {
    this.listeners.add(listener);
  }

  /**
   * Returns the connection of a sandbox's runner on this server instance.
   *
   * @param sandboxId - Sandbox id, or null for a session without one.
   * @returns The welcomed, open connection, or null: no runner is connected here.
   */
  linkOf(sandboxId: string | null): RunnerLink | null {
    const connection = sandboxId === null ? undefined : this.connections.get(sandboxId);
    if (!connection?.ready || connection.socket.readyState !== connection.socket.OPEN) return null;
    return connection.link;
  }

  /**
   * Makes an ephemeral request to the session's runner on this server instance.
   *
   * @param sandboxId - Sandbox of the authorized session.
   * @param sessionId - Session id.
   * @param request - Validated workspace operation.
   * @returns The correlated result or a local routing error.
   */
  requestWorkspace(
    sandboxId: string | null,
    sessionId: string,
    request: WorkspaceRequest,
  ): Promise<WorkspaceRpcResult> {
    const connection = sandboxId === null ? undefined : this.connections.get(sandboxId);
    if (!connection?.ready || connection.socket.readyState !== connection.socket.OPEN) {
      return Promise.resolve({
        status: 'error',
        error: { code: 'runner_unavailable', message: 'No connected runner for this session' },
      });
    }
    if (!connection.capabilities.has('workspace.rpc')) {
      return Promise.resolve({
        status: 'error',
        error: { code: 'unsupported', message: 'Runner does not support workspace requests' },
      });
    }
    return connection.workspace.request(sessionId, request, (message, onError) => {
      connection.socket.send(JSON.stringify(message), (error) => {
        if (error) onError();
      });
    });
  }

  /**
   * Closes every runner connection (runners reconnect to another instance or
   * after the restart) and stops timers.
   */
  close(): void {
    if (this.pingTimer !== null) clearInterval(this.pingTimer);
    if (this.commandTimer !== null) clearInterval(this.commandTimer);
    for (const unsubscribe of this.unsubscribe.splice(0)) unsubscribe();
    for (const connection of this.connections.values()) {
      connection.workspace.close();
      this.retire(connection);
      connection.socket.close(1001, 'server shutting down');
    }
    this.connections.clear();
    this.metrics.runnerConnections.set(0);
    this.wss.close();
    this.agentHostGateway.close();
  }

  private async handleUpgrade(
    request: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    secure: boolean,
  ): Promise<void> {
    // Until `ws` takes over, nobody listens for errors on the raw socket: a
    // client resetting the connection (common after a 401) would otherwise be
    // an uncaught exception that kills the process.
    const onError = (error: Error): void => {
      this.logger.debug('runner upgrade socket error', { error: error.message });
      socket.destroy();
    };
    socket.on('error', onError);
    if (!this.hosts.allows(request)) {
      this.hosts.refuse(request, socket);
      return;
    }
    const path = URL.parse(request.url ?? '/', 'http://localhost')?.pathname;
    if (path === AGENT_HOST_WS_PATH) {
      this.agentHostGateway.upgrade(
        request,
        socket,
        head,
        secure || this.config.sandbox.runnerTls === null,
        secure,
        () => {
          socket.off('error', onError);
        },
      );
      return;
    }
    if (path !== RUNNER_WS_PATH) {
      // Another WebSocket of the server (the browser viewer stream): it added
      // its own error listener before answering that it takes the socket.
      if (
        !secure &&
        [...this.listeners].some((listener) => listener.upgrade?.(request, socket, head) === true)
      )
        socket.off('error', onError);
      else socket.destroy();
      return;
    }
    if (
      !isOwnOrigin(request.headers, secure, this.config.publicOrigin) ||
      (!secure && this.config.sandbox.runnerTls?.required === true)
    ) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    const auth = await this.sandboxes
      .authorizeRunner(request, 'events', 'upgrade')
      .catch(() => ({ ok: false, code: 'unauthorized' }) as const);
    if (!auth.ok) {
      this.metrics.runnerUpgradesRefused.inc({ reason: auth.code });
      refuseUpgrade(socket, auth.code);
      return;
    }
    this.wss.handleUpgrade(request, socket, head, (ws) => {
      socket.off('error', onError);
      this.onConnection(ws, auth.grant);
    });
  }

  private onConnection(socket: WebSocket, grant: RunnerGrant): void {
    const { sandboxId } = grant;
    const previous = this.connections.get(sandboxId);
    if (previous !== undefined) {
      // Fence the old writer first: its queued messages are dropped (F10).
      this.retire(previous);
      previous.workspace.close();
      previous.socket.close(4000, 'replaced by a newer connection');
    }
    const connectionId = randomUUID();
    const connection: Connection = {
      sandboxId,
      id: connectionId,
      grant,
      socket,
      ready: false,
      capabilities: new Set(),
      attachedSessions: new Set(),
      shared: false,
      workspace: new WorkspaceRequests(),
      orchestrator: new OrchestratorChannel(this.orchestratorTools, sandboxId),
      lastSeenAt: Date.now(),
      lastPersistedAt: 0,
      sent: new Map(),
      deliveryQueued: false,
      superseded: false,
      queue: Promise.resolve(),
      inbox: new Set(),
      held: this.inbound.open(),
      gated: false,
      chunks: new EventChunkAssembler(),
      chunkBytes: 0,
      lastChunkCodeUnit: 0,
      link: {
        sandboxId,
        connectionId,
        has: (capability) => connection.capabilities.has(capability),
        send: (message) => {
          if (!this.isCurrent(connection) || socket.readyState !== socket.OPEN) return false;
          socket.send(JSON.stringify(message));
          return true;
        },
      },
    };
    this.connections.set(sandboxId, connection);
    this.metrics.runnerConnectionsOpened.inc();
    this.metrics.runnerConnections.set(this.connections.size);
    this.logger.info('runner connected', { sandboxId });
    // A replacement's hello would wait for these writes, holding budget.
    if (this.writes.has(sandboxId)) this.gate(connection);

    const helloTimer = setTimeout(() => {
      if (!connection.ready) this.closeWithError(connection, 'hello_timeout', 'No hello received');
    }, HELLO_TIMEOUT_MS);

    socket.on('pong', () => {
      this.touch(connection);
    });
    socket.on('message', (data, isBinary) => {
      this.touch(connection);
      const frame = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
      if (isBinary) {
        // Browser frames are valid only after a stream starts here. The relay
        // forwards them immediately, within each stream's rate cap, to viewers
        // with space in their send buffers.
        // Any frames retained for deferred handling must use the inbound budget.
        const expected =
          connection.ready &&
          this.isCurrent(connection) &&
          [...this.listeners].some(
            (listener) => listener.binary?.(connection.link, frame) === true,
          );
        if (!expected) {
          this.closeWithError(connection, 'protocol_error', 'Binary frames are not supported');
        }
        return;
      }
      // Decoded at once: a buffer can be a view that keeps a larger socket chunk alive.
      this.receive(connection, frame.toString('utf8'), frame.length);
    });
    socket.on('close', () => {
      connection.workspace.close();
      clearTimeout(helloTimer);
      this.retire(connection);
      if (this.connections.get(sandboxId) === connection) {
        this.connections.delete(sandboxId);
        this.metrics.runnerConnections.set(this.connections.size);
        void this.sandboxes.runnerDisconnected(connection.grant).catch((error: unknown) => {
          this.logger.warn('failed to record disconnect', { sandboxId, error: String(error) });
        });
      }
      this.logger.info('runner disconnected', { sandboxId });
    });
    socket.on('error', (error) => {
      this.logger.warn('runner socket error', { sandboxId, error: error.message });
    });
  }

  /**
   * Handles transient preview frames immediately and queues other text frames.
   * Queued frames count against the inbound budget until handled or dropped.
   * The runner is no longer read while the budget is spent (SEC-02).
   *
   * @param connection - The receiving connection.
   * @param raw - The frame's text.
   * @param bytes - The frame's size as received.
   */
  private receive(connection: Connection, raw: string, bytes: number): void {
    // A replaced or closing connection's messages are dropped anyway (F10).
    if (!this.isCurrent(connection)) return;
    try {
      if (this.receivePreviewFrame(connection, raw)) return;
    } catch (error) {
      this.failMessageHandling(connection, error);
      return;
    }
    const held: HeldFrame = { raw, bytes };
    connection.inbox.add(held);
    this.inbound.take(connection.held, bytes);
    this.throttle(connection);
    this.enqueue(connection, async () => {
      const text = held.raw;
      // Dropped, and already given back, when the connection was retired.
      if (!connection.inbox.delete(held) || text === null) return;
      held.raw = null;
      try {
        // Each message starts a trace: it comes from a socket, not a request.
        await inSpan('runner.message', { kind: SpanKind.SERVER, root: true }, () =>
          this.handleMessage(connection, text),
        );
      } finally {
        this.inbound.give(connection.held, held.bytes);
        this.unthrottle();
      }
    });
  }

  private receivePreviewFrame(connection: Connection, raw: string): boolean {
    // The runner emits literal preview discriminants. Leave other frames
    // and malformed messages to the normal validation path.
    if (
      !connection.ready ||
      !connection.capabilities.has('preview') ||
      !raw.includes('"preview.')
    ) {
      return false;
    }
    let message: RunnerMessage;
    try {
      message = parseRunnerMessage(raw);
    } catch {
      return false;
    }
    return this.dispatchPreviewFrame(connection, message);
  }

  private dispatchPreviewFrame(connection: Connection, message: RunnerMessage): boolean {
    switch (message.type) {
      case 'preview.ready':
      case 'preview.headers':
      case 'preview.data':
      case 'preview.ack':
      case 'preview.end':
      case 'preview.abort':
        if (connection.capabilities.has('preview')) {
          for (const listener of this.listeners) listener.message?.(connection.link, message);
        }
        return true;
      default:
        return false;
    }
  }

  /**
   * Stops reading the connection when it holds its share of the inbound
   * budget, and, when the server holds all of it, every connection with
   * frames waiting. One with none is still read, a frame at a time, so
   * that a runner with no backlog can, say, finish a detach in time.
   *
   * @param connection - The connection that just received a frame.
   */
  private throttle(connection: Connection): void {
    if (!this.inbound.totalAllows()) {
      for (const current of this.connections.values()) {
        if (!this.inbound.allows(current.held)) this.pause(current);
      }
    } else if (!this.inbound.allows(connection.held)) {
      this.pause(connection);
    }
  }

  /** Reads again every paused connection that fits the inbound budget and is not gated. */
  private unthrottle(): void {
    for (const connection of this.paused) {
      if (!connection.gated && this.inbound.allows(connection.held)) this.resume(connection);
    }
  }

  /**
   * Does not read a replacement connection until the work of the
   * connections it replaced settles. Its `hello` would wait for an ingest,
   * or for the same locked row as a command delivery still in progress,
   * charged to the inbound budget and holding a database connection, and
   * both would outlive the socket if it were replaced in turn: replacing it
   * again and again would spend the budget and the database pool. One
   * wake-up per sandbox reads whichever connection is current then.
   *
   * @param connection - The new, current connection of a sandbox with work in progress.
   */
  private gate(connection: Connection): void {
    connection.gated = true;
    this.pause(connection);
    const { sandboxId } = connection;
    if (this.wakeups.has(sandboxId)) return;
    this.wakeups.add(sandboxId);
    void this.writesSettled(sandboxId).then(() => {
      this.wakeups.delete(sandboxId);
      const current = this.connections.get(sandboxId);
      if (current?.gated !== true) return;
      current.gated = false;
      if (this.inbound.allows(current.held)) this.resume(current);
    });
  }

  /**
   * Waits until a sandbox has no write in progress.
   *
   * @param sandboxId - The sandbox.
   */
  private async writesSettled(sandboxId: string): Promise<void> {
    for (;;) {
      const pending = this.writes.get(sandboxId);
      if (pending === undefined) return;
      await Promise.allSettled([...pending]);
    }
  }

  private pause(connection: Connection): void {
    if (this.paused.has(connection)) return;
    this.paused.add(connection);
    connection.socket.pause();
    this.logger.debug('runner paused: inbound frames at their budget', {
      sandboxId: connection.sandboxId,
      held: connection.held,
      total: this.inbound.usage(),
    });
  }

  private resume(connection: Connection): void {
    if (!this.paused.delete(connection)) return;
    // Its silence while paused was the server's doing.
    connection.lastSeenAt = Date.now();
    connection.socket.resume();
  }

  /**
   * Takes a connection's right to write away: the frames it sent that wait
   * in its queue are dropped and given back to the inbound budget (the
   * runner resends unacked events), and it is read again so that its close
   * handshake completes. Its later messages are dropped on receipt.
   *
   * @param connection - The replaced, failed or closed connection.
   */
  private retire(connection: Connection): void {
    if (!connection.superseded) {
      connection.superseded = true;
      for (const listener of this.listeners) listener.closed?.(connection.link);
    }
    this.resetChunks(connection);
    for (const held of connection.inbox) {
      held.raw = null;
      this.inbound.give(connection.held, held.bytes);
    }
    connection.inbox.clear();
    // What it is still handling (an ingest, a command delivery waiting on a
    // locked row) keeps the sandbox's next connection unread until it is done.
    void this.trackWrite(connection.sandboxId, connection.queue);
    this.resume(connection);
    this.unthrottle();
  }

  private async handleMessage(connection: Connection, raw: string): Promise<void> {
    if (!this.isCurrent(connection)) {
      this.logger.debug('dropping a message from an inactive runner connection', {
        sandboxId: connection.sandboxId,
      });
      return;
    }
    // For queued frames: the sandbox may have moved to another generation, here
    // or on another server instance, since the last one.
    const refused = await this.sandboxes.runnerGrantRefusal(connection.grant);
    if (refused !== null) {
      this.refuse(connection, refused);
      return;
    }
    if (!this.isCurrent(connection)) return;
    let message: RunnerMessage;
    try {
      message = parseRunnerMessage(raw);
    } catch {
      // A tool request whose body does not parse fails that tool call only.
      const refused =
        connection.ready &&
        connection.orchestrator.refuseInvalid(raw, (response) => {
          this.send(connection, response);
        });
      if (refused) return;
      // Validation errors can include the raw value of a malformed field.
      this.closeWithError(connection, 'protocol_error', 'Invalid runner message');
      return;
    }
    if (!connection.ready && message.type !== 'hello') {
      this.closeWithError(connection, 'protocol_error', 'Expected hello');
      return;
    }
    const span = trace.getActiveSpan();
    span?.updateName(`runner.message ${message.type}`);
    span?.setAttribute('orch.runner.message_type', message.type);
    if (this.dispatchPreviewFrame(connection, message)) return;
    switch (message.type) {
      case 'hello':
        await this.onHello(connection, message);
        return;
      case 'events':
        await this.ingest(connection, message.sessionId, message.events as SessionEvent[]);
        return;
      case 'worker.update':
        await this.ingest(connection, message.sessionId, [message.event]);
        return;
      case 'event.chunk': {
        let event: SessionEvent | null;
        try {
          if (message.index === 0 && connection.chunkBytes > 0) this.resetChunks(connection);
          const first = message.data.charCodeAt(0);
          const previous = connection.lastChunkCodeUnit;
          // A split surrogate uses six encoded bytes separately and four when joined.
          const splitPair =
            previous >= 0xd800 && previous <= 0xdbff && first >= 0xdc00 && first <= 0xdfff;
          const bytes = Buffer.byteLength(message.data, 'utf8') - (splitPair ? 2 : 0);
          const { maxEventBytes, maxTotalBytes } = this.config.runnerChunks;
          if (connection.chunkBytes + bytes > maxEventBytes) {
            throw new Error('Chunked event exceeds the byte limit');
          }
          if (this.chunkBytes + bytes > maxTotalBytes) {
            throw new Error('Server chunk reassembly exceeds the total byte limit');
          }
          this.chunkBytes += bytes;
          connection.chunkBytes += bytes;
          if (message.data.length > 0) {
            connection.lastChunkCodeUnit = message.data.charCodeAt(message.data.length - 1);
          }
          event = connection.chunks.add(message);
        } catch {
          // JSON and schema errors can contain private text from the event.
          this.closeWithError(connection, 'protocol_error', 'Invalid event chunk');
          return;
        }
        if (event !== null) {
          this.resetChunks(connection);
          await this.ingest(connection, message.sessionId, [event]);
        }
        return;
      }
      case 'agent_host.host':
        this.closeWithError(
          connection,
          'protocol_error',
          'Agent host frame on a sandbox connection',
        );
        return;
      case 'agent_host.sandbox': {
        const reply = await this.agentHostMailbox.sandbox(connection.grant, message.request);
        this.send(connection, reply);
        return;
      }
      case 'workspace.response':
        connection.workspace.receive(message);
        return;
      case 'orchestrator.request':
        // Not awaited: the answer comes when the request is served.
        connection.orchestrator.receive(message, (response) => {
          this.send(connection, response);
        });
        return;
      case 'preview.ports':
        if (!connection.capabilities.has('preview')) return;
        await this.trackWrite(
          connection.sandboxId,
          this.db
            .updateTable('sandboxes')
            .set({
              preview_ports: [...new Set(message.ports)].sort((a, b) => a - b),
              preview_ports_connection_id: connection.id,
            })
            .where('id', '=', connection.sandboxId)
            .where('runner_connection_id', '=', connection.id)
            .where('runner_connected', '=', true)
            .where('status', '=', 'running')
            .execute(),
        );
        // A refresh on the current connection may also close live tunnels to ports that disappeared.
        for (const listener of this.listeners) listener.message?.(connection.link, message);
        return;
      case 'browser.response':
        for (const listener of this.listeners) listener.message?.(connection.link, message);
        return;
      case 'command.ack': {
        const refusal = await this.trackWrite(
          connection.sandboxId,
          this.commands.settleFromRunner(connection.grant, message.commandId, null),
        );
        if (refusal !== null) {
          this.refuse(connection, refusal);
          return;
        }
        await this.confirmReceipts(connection, [message.commandId]);
        return;
      }
      case 'command.receipts':
        await this.confirmReceipts(connection, message.commandIds);
        return;
      case 'resources.usage':
        await recordSandboxUsage(this.db, connection.grant, message);
        return;
      case 'command.reject':
        this.logger.warn('runner rejected a command', {
          sandboxId: connection.sandboxId,
          commandId: message.commandId,
          message: message.message,
        });
        await this.rejectCommand(connection, message.commandId, message.message);
        return;
    }
  }

  /**
   * Stores events of a session and answers with an ack, a `session.closed`
   * or, after a sequence gap, a forced resynchronisation.
   *
   * @param connection - The runner connection.
   * @param sessionId - Session of the events.
   * @param events - Consecutive events.
   */
  private async ingest(
    connection: Connection,
    sessionId: string,
    events: SessionEvent[],
  ): Promise<void> {
    const result = await this.trackWrite(
      connection.sandboxId,
      this.eventLog.ingestRunnerEvents(
        connection.sandboxId,
        sessionId,
        events,
        () => this.isCurrent(connection),
        connection.grant,
      ),
    );
    if (result.stored > 0) this.metrics.eventsIngested.inc(result.stored);
    if (result.superseded || !this.isCurrent(connection)) return;
    if (result.refused !== null) {
      this.refuse(connection, result.refused);
      return;
    }
    if (result.conflictSeq !== null) {
      this.logger.error('two different events at the same seq; the runner must resynchronise', {
        sandboxId: connection.sandboxId,
        sessionId,
        seq: result.conflictSeq,
      });
      this.closeWithError(
        connection,
        'seq_conflict',
        `Seq ${String(result.conflictSeq)} differs from the stored event`,
      );
      return;
    }
    if (result.rejected !== null) {
      if (result.closedReason === null) {
        this.closeWithError(connection, 'protocol_error', result.rejected);
        return;
      }
      this.send(connection, { type: 'error', code: 'protocol_error', message: result.rejected });
    }
    if (result.closedReason !== null) {
      this.send(connection, { type: 'session.closed', sessionId, reason: result.closedReason });
      return;
    }
    this.send(connection, { type: 'ack', sessionId, upToSeq: result.upToSeq });
    if (result.gap) {
      // Lost events in the middle: force a hello/welcome resynchronisation.
      this.closeWithError(connection, 'resync', 'Sequence gap; reconnect and resend');
    }
  }

  /**
   * Records work in progress for its sandbox until it settles, so that a
   * later connection of that sandbox waits for it (see {@link writes}).
   *
   * @param sandboxId - Sandbox of the connection doing the work.
   * @param write - The work, started synchronously by the caller (so a
   *   message accepted before a replacement is always recorded).
   * @returns The same promise.
   */
  private trackWrite<T>(sandboxId: string, write: Promise<T>): Promise<T> {
    let pending = this.writes.get(sandboxId);
    if (pending === undefined) {
      pending = new Set();
      this.writes.set(sandboxId, pending);
    }
    const set = pending;
    set.add(write);
    const settle = (): void => {
      set.delete(write);
      if (set.size === 0 && this.writes.get(sandboxId) === set) this.writes.delete(sandboxId);
    };
    write.then(settle, settle);
    return write;
  }

  /**
   * Tells whether a connection is still the sandbox's current runner
   * connection (the only one allowed to write events and ack commands).
   *
   * @param connection - The connection.
   * @returns True when current.
   */
  private isCurrent(connection: Connection): boolean {
    return !connection.superseded && this.connections.get(connection.sandboxId) === connection;
  }

  private async onHello(
    connection: Connection,
    hello: Extract<RunnerMessage, { type: 'hello' }>,
  ): Promise<void> {
    if (connection.ready) {
      this.closeWithError(connection, 'protocol_error', 'Duplicate hello');
      return;
    }
    if (!isCompatibleProtocol(hello.protocolVersion)) {
      const message = `The server speaks runner protocol ${PROTOCOL_VERSION.toString()}, but the sandbox speaks ${hello.protocolVersion.toString()}. Rebuild the sandbox image from the same version as the server.`;
      this.closeWithError(connection, 'protocol_version', message);
      await this.sandboxes.failRunnerStart(connection.grant, message);
      return;
    }
    if (hello.sandboxId !== connection.sandboxId) {
      const message =
        'The sandbox runner reported an ID that does not match its token. Restart the session to provision a new sandbox.';
      this.closeWithError(connection, 'unauthorized', message);
      await this.sandboxes.failRunnerStart(connection.grant, message);
      return;
    }
    // An ingest started by an earlier connection of this sandbox (replaced,
    // or already closed) may still be committing or rolling back: the
    // watermarks are read once every one of them is done (F10). No new one
    // can start meanwhile: only the current connection's messages are
    // handled, and this hello is its first.
    await Promise.allSettled([...(this.writes.get(connection.sandboxId) ?? [])]);
    if (!this.isCurrent(connection)) return;
    const capabilities = RUNNER_CAPABILITIES.filter((capability) =>
      hello.capabilities?.includes(capability),
    );
    const sandbox = await this.sandboxes.find(connection.sandboxId);
    if (sandbox?.has_shared_sessions && !capabilities.includes(SHARED_SANDBOX_CAPABILITY)) {
      const reason = 'The sandbox image does not support shared sessions';
      if (this.isCurrent(connection)) this.closeWithError(connection, 'unauthorized', reason);
      await this.sandboxes.failRunnerStart(connection.grant, reason);
      return;
    }
    // Recorded first, with the sandbox's tokens locked: the writes of a
    // connection this one replaced on another server have committed (or are
    // refused from now on), so the watermarks read next include them.
    const connected = await this.trackWrite(
      connection.sandboxId,
      this.sandboxes.runnerConnected(connection.grant, capabilities, connection.id),
    );
    if (!this.isCurrent(connection)) return;
    if (!connected) {
      const refusal = await this.sandboxes.runnerGrantRefusal(connection.grant);
      this.refuse(connection, refusal ?? 'unauthorized');
      return;
    }
    connection.grant = { ...connection.grant, connectionId: connection.id };
    connection.capabilities = new Set(capabilities);
    if (
      connection.capabilities.has(SESSION_RECOVERY_CAPABILITY) &&
      hello.recoveryWorkspaces !== undefined
    ) {
      const changed = await this.trackWrite(
        connection.sandboxId,
        recoverSessions(
          { db: this.db, commands: this.commands, eventLog: this.eventLog, jobs: this.jobs },
          connection.grant,
          hello,
          () => this.isCurrent(connection),
        ),
      );
      for (const sessionId of changed) this.eventLog.notifyAppended(sessionId);
      if (!this.isCurrent(connection)) return;
    }
    const sessions = await this.db
      .selectFrom('sessions')
      .select(['id', 'status', 'last_seq', 'role', 'project_id', 'agent_account_organization_id'])
      .where('sandbox_id', '=', connection.sandboxId)
      .execute();
    const live = sessions.filter((session) => !isTerminalSessionStatus(session.status));
    const liveIds = new Set(live.map((session) => session.id));
    const known = new Set([
      ...hello.sessions.map(({ sessionId }) => sessionId),
      ...(hello.recoveryWorkspaces ?? []),
    ]);
    const closed = [...known].filter((sessionId) => !liveIds.has(sessionId));
    if (!this.isCurrent(connection)) return;
    if (!connection.capabilities.has('reviews') && live.some(({ role }) => role === 'reviewer')) {
      await this.trackWrite(
        connection.sandboxId,
        this.reviews.runnerLacksReviews(connection.sandboxId, () => this.isCurrent(connection)),
      );
      if (!this.isCurrent(connection)) return;
    }
    this.send(connection, {
      type: 'welcome',
      protocolVersion: PROTOCOL_VERSION,
      sandboxId: connection.sandboxId,
      acked: live.map((session) => ({ sessionId: session.id, lastSeq: session.last_seq })),
      closed,
      // Sessions of an organization (a project's, or a standalone chat started
      // in one) start turns only after admission: kill switch and budgets.
      ...(live.some(
        (session) => session.project_id !== null || session.agent_account_organization_id !== null,
      )
        ? { turnAdmission: true }
        : {}),
      ...(connection.capabilities.has('preview') ? { preview: true } : {}),
      ...(connection.capabilities.has('command.receipts') ? { commandReceipts: true } : {}),
      ...(connection.capabilities.has('worker.updates') ? { workerUpdates: true } : {}),
      resourceUsage: true,
    });
    connection.ready = true;
    connection.shared = sandbox?.has_shared_sessions === true;
    connection.attachedSessions = liveIds;
    for (const listener of this.listeners) listener.ready?.(connection.link);
    await this.deliverCommands(connection);
  }

  private async closeEndedSessions(connection: Connection): Promise<void> {
    if (!connection.shared || connection.attachedSessions.size === 0) return;
    const live = await this.db
      .selectFrom('sessions')
      .select('id')
      .where('sandbox_id', '=', connection.sandboxId)
      .where('id', 'in', [...connection.attachedSessions])
      .where('status', 'not in', TERMINAL_SESSION_STATUSES)
      .execute();
    if (!this.isCurrent(connection)) return;
    const liveIds = new Set(live.map(({ id }) => id));
    for (const sessionId of connection.attachedSessions) {
      if (liveIds.has(sessionId)) continue;
      connection.attachedSessions.delete(sessionId);
      this.send(connection, { type: 'session.closed', sessionId, reason: 'Session ended' });
    }
  }

  private async confirmReceipts(connection: Connection, ids: string[]): Promise<void> {
    if (!connection.capabilities.has('command.receipts') || !this.isCurrent(connection)) return;
    const settled = await this.commands.settled(connection.sandboxId, ids);
    if (!this.isCurrent(connection)) return;
    const bySession = new Map<string, string[]>();
    for (const { id, session_id } of settled) {
      const sessionIds = bySession.get(session_id);
      if (sessionIds === undefined) bySession.set(session_id, [id]);
      else sessionIds.push(id);
    }
    for (const [sessionId, commandIds] of bySession) {
      this.send(connection, { type: 'command.settled', sessionId, commandIds });
    }
  }

  private queueDelivery(connection: Connection): void {
    if (!connection.ready || connection.deliveryQueued || !this.isCurrent(connection)) return;
    connection.deliveryQueued = true;
    this.enqueue(connection, async () => {
      connection.deliveryQueued = false;
      await this.deliverCommands(connection);
    });
  }

  private async deliverCommands(connection: Connection): Promise<void> {
    if (!this.isCurrent(connection) || connection.socket.readyState !== connection.socket.OPEN)
      return;
    // Commands carry prompts: none goes to a connection of an earlier generation.
    const refused = await this.sandboxes.runnerGrantRefusal(connection.grant);
    if (refused !== null) {
      if (this.isCurrent(connection)) this.refuse(connection, refused);
      return;
    }
    await this.closeEndedSessions(connection);
    const pending = await this.commands.pending(connection.sandboxId);
    if (!this.isCurrent(connection)) return;
    const supports = (capability: RunnerCapability): boolean =>
      connection.capabilities.has(capability);
    const pendingIds = new Set(pending.map(({ commandId }) => commandId));
    for (const id of connection.sent.keys()) {
      if (!pendingIds.has(id)) connection.sent.delete(id);
    }
    const retryBefore = performance.now() - COMMAND_ACK_TIMEOUT_MS;
    for (const command of pending) {
      if (!this.isCurrent(connection)) return;
      const sentAt = connection.sent.get(command.commandId);
      // An ack can be queued behind earlier frames or still waiting in a paused socket.
      if (
        sentAt !== undefined &&
        (sentAt > retryBefore ||
          !supports('command.receipts') ||
          connection.inbox.size > 0 ||
          this.paused.has(connection))
      ) {
        continue;
      }
      switch (command.kind) {
        case 'sandbox.sleep':
          if (
            !supports('sandbox.sleep') ||
            (command.sessionIds !== undefined && !supports(SHARED_SANDBOX_CAPABILITY))
          ) {
            await this.commands.settle(
              connection.sandboxId,
              command.commandId,
              'Runner does not support idle stop',
            );
            continue;
          }
          break;
        case 'session.configure':
        case 'session.cancel_prompt':
        case 'session.transfer':
        case 'session.handoff':
          if (
            !supports(command.kind) ||
            (command.kind === 'session.configure' &&
              ((command.approvalMode !== undefined && !supports('approval_modes')) ||
                (command.agentOptions !== undefined && !supports('agent_options'))))
          ) {
            await this.commands.settle(
              connection.sandboxId,
              command.commandId,
              'Runner does not support requested settings or command',
            );
            continue;
          }
          break;
        case 'session.edit_prompt':
        case 'session.reorder_prompts':
          if (!supports('prompt.queue_management')) {
            await this.commands.settle(
              connection.sandboxId,
              command.commandId,
              'prompt_queue_unsupported',
            );
            continue;
          }
          break;
        case 'session.stop_task':
          if (!supports('tasks')) {
            await this.commands.settle(
              connection.sandboxId,
              command.commandId,
              'Runner does not support background tasks',
            );
            continue;
          }
          break;
        case 'session.prompt':
          if (command.source?.kind === 'worker_report' && !supports('worker.updates')) continue;
          if (command.source?.kind === 'automation' && !supports('automation.prompts')) {
            delete command.source;
          }
          if (command.attachments !== undefined && !supports('prompt.attachments')) {
            await this.commands.settle(
              connection.sandboxId,
              command.commandId,
              'Runner does not support attachments',
            );
            continue;
          }
          if (isOrchestratorPromptSource(command.source)) {
            if (!supports('orchestrator.prompts')) {
              const ended = await this.rejectCommand(
                connection,
                command.commandId,
                'Runner does not support prompts of an orchestrator',
              );
              if (ended || !this.isCurrent(connection)) return;
              continue;
            }
          } else if (command.source !== undefined && command.source.kind !== 'automation') {
            // An older runner would drop the source and record the prompt as
            // the user's. `reviews` implies `prompt.source`.
            const review = command.source.kind === 'review_request';
            const builtIn =
              command.source.kind === 'review_comments' && command.source.origin === 'built_in';
            const capability = review ? 'reviews' : 'prompt.source';
            if (!supports(capability) && (review || !supports('reviews'))) {
              if (!this.isCurrent(connection)) return;
              if (review || builtIn) {
                await this.commands.settle(
                  connection.sandboxId,
                  command.commandId,
                  `The runner does not support ${capability}.`,
                );
              }
              // Git host automation waits in the outbox for a capable runner.
              continue;
            }
            if (review || builtIn) {
              const { dispatched, refused, deferred } = await this.reviews.dispatchPrompt(
                command,
                connection.grant,
                () => {
                  this.sendCommand(connection, command);
                },
              );
              if (!this.isCurrent(connection)) return;
              if (refused !== null) {
                this.refuse(connection, refused);
                return;
              }
              if (!dispatched && deferred !== true) {
                await this.commands.settle(
                  connection.sandboxId,
                  command.commandId,
                  'The review or session is closed.',
                );
              }
              continue;
            }
            if (
              isAutoFixSource(command.source) &&
              !(await this.commands.reserveAutomationPrompt(
                connection.sandboxId,
                command.commandId,
              ))
            ) {
              continue;
            }
          }
          break;
        case 'session.attach': {
          if (!supports('session.configure')) {
            delete command.model;
            delete command.effort;
            delete command.approvalMode;
          } else if (!supports('approval_modes')) {
            delete command.approvalMode;
          }
          // An older runner would not apply them: the session runs without,
          // and its row says so (Postgres matches what runs).
          if (!supports('agent_options') && command.agentOptions !== undefined) {
            delete command.agentOptions;
            await this.db
              .updateTable('sessions')
              .set({ agent_options: '{}' })
              .where('id', '=', command.sessionId)
              .execute();
          }
          if (!supports('git.branches')) {
            delete command.branch;
            delete command.baseBranch;
            delete command.recoveryBranch;
          }
          const refusal =
            (command.repositories?.length ?? 0) > 1 && !supports('git.repositories')
              ? 'The runner image does not support multiple repositories. Rebuild the sandbox image.'
              : command.sharedWorkspace && !supports(SHARED_SANDBOX_CAPABILITY)
                ? 'The runner image does not support shared sandboxes.'
                : command.agentExecutionMode === 'agent_host' && !supports(AGENT_HOST_CAPABILITY)
                  ? 'The runner does not support agent_host mode. Rebuild the sandbox image.'
                  : command.recovery && !supports(SESSION_RECOVERY_CAPABILITY)
                    ? 'The runner does not support session recovery. Rebuild the sandbox image.'
                    : command.requireBranch === true &&
                        (!supports('session.transfer') || !supports('git.branches'))
                      ? 'The runner image does not support session continuation.'
                      : await this.projectSettings.attachRefusal(command, supports);
          if (!this.isCurrent(connection)) return;
          if (refusal !== null) {
            this.logger.warn('runner cannot attach the session', {
              sandboxId: connection.sandboxId,
              sessionId: command.sessionId,
              reason: refusal,
            });
            await this.trackWrite(
              connection.sandboxId,
              this.sandboxes.failUnsupported(connection.grant, command.sessionId, refusal, () =>
                this.isCurrent(connection),
              ),
            );
            return;
          }
          break;
        }
        case 'session.network_denied':
          // A notice only: an older runner never sees it, the server's log
          // line stays the record of the refusal.
          if (!supports('network.denied')) {
            await this.commands.settle(
              connection.sandboxId,
              command.commandId,
              'Runner does not report network denials',
            );
            continue;
          }
          break;
        case 'session.run_script':
        case 'session.stop_script':
          // Stored for a runner that announced `scripts`; another one (an
          // older image after a restart) would never ack them.
          if (!supports('scripts')) {
            await this.commands.settle(
              connection.sandboxId,
              command.commandId,
              'Runner does not support scripts',
            );
            continue;
          }
          break;
        case 'session.link_pull_request':
        case 'session.fail_pull_request': {
          if (supports('pull_requests')) break;
          if (command.kind === 'session.link_pull_request') {
            const detected = await this.db
              .selectFrom('pull_request_actions')
              .select('id')
              .where('session_id', '=', command.sessionId)
              .where('kind', '=', 'link')
              .where('command_id', '=', command.commandId)
              .executeTakeFirst();
            if (detected !== undefined) continue;
          }
          if (!this.isCurrent(connection)) return;
          await this.commands.settle(
            connection.sandboxId,
            command.commandId,
            'Runner does not support pull requests',
          );
          continue;
        }
      }
      if (!(await this.sendFenced(connection, command))) return;
    }
  }

  /**
   * Sends a command while the tokens of the connection's generation are
   * locked (`checkRunnerGrant`). The end of the sandbox, on any server
   * instance, then commits either after the send or before the check, which
   * refuses the command and closes the connection: a command read from the
   * outbox before that end is not sent after it.
   *
   * @param connection - The connection.
   * @param command - The command.
   * @returns Whether the connection may go on (false once it is refused).
   */
  private async sendFenced(connection: Connection, command: RunnerCommand): Promise<boolean> {
    const refused = await inSpan(
      `runner.command ${command.kind}`,
      { kind: SpanKind.PRODUCER, attributes: { 'orch.runner.command_kind': command.kind } },
      () =>
        this.db.transaction().execute(async (tx) => {
          const refusal = await checkRunnerGrant(tx, connection.grant, true);
          if (refusal === null) {
            const sandbox = await tx
              .selectFrom('sandboxes')
              .select([
                'status',
                'idle_command_id',
                'wake_attempt_id',
                'wake_session_id',
                'has_shared_sessions',
              ])
              .where('id', '=', connection.sandboxId)
              .executeTakeFirstOrThrow();
            // The addressed attach or a recovery attach can report readiness during wake.
            const wakeAttach =
              command.kind === 'session.attach' &&
              (command.recovery === true ||
                (sandbox.has_shared_sessions && sandbox.wake_session_id === command.sessionId));
            const member = await tx
              .selectFrom('sessions')
              .select('status')
              .where('id', '=', command.sessionId)
              .where('sandbox_id', '=', connection.sandboxId)
              .executeTakeFirst();
            if (
              member !== undefined &&
              !isTerminalSessionStatus(member.status) &&
              (sandbox.wake_attempt_id === null || wakeAttach) &&
              (sandbox.status !== 'idle_stopping' || sandbox.idle_command_id === command.commandId)
            ) {
              this.sendCommand(connection, command);
            }
          }
          return refusal;
        }),
    );
    if (refused === null) return true;
    if (this.isCurrent(connection)) this.refuse(connection, refused);
    return false;
  }

  private sendCommand(connection: Connection, command: RunnerCommand): void {
    if (!this.isCurrent(connection) || connection.socket.readyState !== connection.socket.OPEN)
      return;
    if (command.kind === 'session.attach') {
      connection.attachedSessions.add(command.sessionId);
      if (command.sharedWorkspace === true) connection.shared = true;
    }
    connection.sent.set(command.commandId, performance.now());
    this.metrics.runnerCommandsSent.inc({ kind: command.kind });
    this.send(connection, { type: 'command', command });
  }

  private async rejectCommand(
    connection: Connection,
    commandId: string,
    reason: string,
  ): Promise<boolean> {
    const ended = await this.trackWrite(
      connection.sandboxId,
      this.sandboxes.failWorkerStart(connection.grant, commandId, reason, () =>
        this.isCurrent(connection),
      ),
    );
    if (this.isCurrent(connection)) {
      if (ended === 'sandbox') {
        this.closeWithError(connection, 'protocol_error', 'The worker’s initial prompt failed');
      } else if (ended === null) {
        const refusal = await this.commands.settleFromRunner(
          connection.grant,
          commandId,
          secrets.redact(reason),
        );
        // Its caller sees the connection is no longer current.
        if (refusal !== null) this.refuse(connection, refusal);
      }
    }
    return ended !== null;
  }

  private enqueue(connection: Connection, task: () => Promise<void>): void {
    connection.queue = connection.queue.then(task).catch((error: unknown) => {
      this.failMessageHandling(connection, error);
    });
  }

  private failMessageHandling(connection: Connection, error: unknown): void {
    this.logger.error('runner message handling failed', {
      sandboxId: connection.sandboxId,
      error: String(error),
    });
    // The runner resends unacked events and commands after reconnecting.
    this.retire(connection);
    connection.socket.close(1011, 'internal error');
  }

  private send(connection: Connection, message: ServerMessage): void {
    if (connection.socket.readyState === connection.socket.OPEN) {
      connection.socket.send(JSON.stringify(message));
    }
  }

  /**
   * Closes a connection whose token no longer holds, telling the runner why.
   *
   * @param connection - The connection.
   * @param code - The refusal.
   */
  private refuse(connection: Connection, code: RunnerGrantRefusal): void {
    if (code !== 'replaced') {
      this.closeWithError(connection, code, REFUSAL_MESSAGES[code]);
      return;
    }
    // Its runner already uses the newer connection: no message to tell.
    this.retire(connection);
    connection.workspace.close();
    this.logger.info('runner connection replaced on another server', {
      sandboxId: connection.sandboxId,
    });
    connection.socket.close(4000, 'replaced by a newer connection');
  }

  private closeWithError(connection: Connection, code: string, message: string): void {
    this.retire(connection);
    this.logger.warn('closing runner connection', {
      sandboxId: connection.sandboxId,
      code,
      message,
    });
    this.send(connection, { type: 'error', code, message });
    connection.socket.close(4001, code);
  }

  private resetChunks(connection: Connection): void {
    this.chunkBytes -= connection.chunkBytes;
    connection.chunkBytes = 0;
    connection.lastChunkCodeUnit = 0;
    connection.chunks = new EventChunkAssembler();
  }

  private touch(connection: Connection): void {
    const now = Date.now();
    connection.lastSeenAt = now;
    // Persist liveness at most every few seconds per runner.
    if (now - connection.lastPersistedAt > 5_000) {
      connection.lastPersistedAt = now;
      void this.sandboxes.runnerSeen(connection.grant).catch(() => undefined);
    }
  }

  /**
   * Closes the connections whose token no longer holds: their sandbox ended
   * (SEC-15) or moved to another generation. The token is refused from then
   * on, so what holds it keeps nothing open either. Also covers a silent
   * connection, which no frame check would reach.
   *
   * @param connections - Connections to check against their sandbox rows.
   */
  private async revalidate(connections: Connection[]): Promise<void> {
    let refusals: Map<string, RunnerGrantRefusal>;
    try {
      refusals = await this.sandboxes.runnerRefusals(connections.map(({ grant }) => grant));
    } catch (error) {
      // The next liveness pass checks again.
      this.logger.warn('could not check runner sandboxes', { error: String(error) });
      return;
    }
    for (const connection of connections) {
      const refusal = refusals.get(connection.sandboxId);
      if (refusal !== undefined && this.isCurrent(connection)) this.refuse(connection, refusal);
    }
  }

  /**
   * Records again the connections this server holds whose record another
   * server released while they stayed open: after this server was taken for
   * gone (`ServerInstances.onRejoin`), and at every liveness pass. A close
   * always wins: a connection that closed before the repair reached Postgres
   * has its disconnect written again after it.
   */
  private async reassert(): Promise<void> {
    const held = [...this.connections.values()].filter((connection) => this.isCurrent(connection));
    try {
      const restored = await this.sandboxes.reassertRunners(held.map(({ grant }) => grant));
      // A connection that closed while the repair was on its way: its
      // disconnect may have been written first, so the close is written again.
      for (const connection of held) {
        if (
          restored.has(connection.sandboxId) &&
          (!this.isCurrent(connection) || connection.socket.readyState !== connection.socket.OPEN)
        ) {
          await this.sandboxes.runnerDisconnected(connection.grant);
        }
      }
    } catch (error) {
      this.logger.warn('could not record the runner connections again', { error: String(error) });
    }
  }

  private pingAll(): void {
    // Also catches an end this instance was not told about (another
    // instance, a lost signal).
    void this.revalidate([...this.connections.values()]);
    // And a record another server released while the connection stayed open.
    void this.reassert();
    const now = Date.now();
    for (const connection of this.connections.values()) {
      // A paused runner is not read: its pongs wait in the socket.
      if (now - connection.lastSeenAt > DEAD_AFTER_MS && !this.paused.has(connection)) {
        this.logger.warn('runner unresponsive; terminating', { sandboxId: connection.sandboxId });
        connection.socket.terminate();
        continue;
      }
      connection.socket.ping();
    }
  }
}

/**
 * Answers a refused runner upgrade with its status and a `RunnerAuthError`
 * body, then closes the socket.
 *
 * @param socket - The raw socket of the upgrade request.
 * @param code - Why the token is refused.
 */
function refuseUpgrade(socket: Duplex, code: RunnerAuthErrorCode): void {
  const statusCode = RUNNER_AUTH_HTTP_STATUS[code];
  const reason = STATUS_CODES[statusCode] ?? 'Refused';
  const body: RunnerAuthError = {
    statusCode,
    error: reason,
    message: code === 'unauthorized' ? 'Missing or invalid runner token' : REFUSAL_MESSAGES[code],
    code,
  };
  const text = JSON.stringify(body);
  socket.end(
    `HTTP/1.1 ${String(statusCode)} ${reason}\r\nConnection: close\r\n` +
      `Content-Type: application/json\r\nContent-Length: ${String(Buffer.byteLength(text))}\r\n\r\n${text}`,
  );
}
