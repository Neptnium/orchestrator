import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { Inject, Injectable } from '@nestjs/common';
import {
  EventChunkAssembler,
  isAutoFixSource,
  isCompatibleProtocol,
  MAX_FRAME_BYTES,
  isTerminalSessionStatus,
  parseRunnerMessage,
  PROTOCOL_VERSION,
  RUNNER_WS_PATH,
  RUNNER_CAPABILITIES,
  type RunnerCapability,
  type RunnerMessage,
  type ServerMessage,
  type SessionEvent,
  type WorkspaceRequest,
  type WorkspaceRpcResult,
} from '@app/protocol';
import { type WebSocket, WebSocketServer } from 'ws';
import { EVENT_BUS, type EventBus } from '../bus/event-bus.js';
import { JsonLogger, LOGGER } from '../common/logger.js';
import { secrets } from '../common/secrets.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DATABASE, type Db } from '../db/database.js';
import { EventLogService } from '../events/event-log.service.js';
import { OrchestratorChannel } from '../orchestrator/orchestrator-channel.js';
import { isOrchestratorPromptSource } from '../orchestrator/orchestrator-prompts.js';
import { OrchestratorToolsService } from '../orchestrator/orchestrator-tools.service.js';
import { SandboxesService } from '../sandboxes/sandboxes.service.js';
import { ReviewsService } from '../reviews/reviews.service.js';
import { CommandsService } from '../sessions/commands.service.js';
import { WorkspaceRequests } from './workspace-requests.js';

/** The server pings every runner this often. */
const PING_INTERVAL_MS = 15_000;
/** A runner silent for this long is considered gone. */
const DEAD_AFTER_MS = 45_000;
/** A runner must send `hello` within this delay after connecting. */
const HELLO_TIMEOUT_MS = 10_000;

/** State of one runner connection. Connection-scoped only: losing it loses nothing. */
interface Connection {
  sandboxId: string;
  socket: WebSocket;
  ready: boolean;
  capabilities: Set<string>;
  workspace: WorkspaceRequests;
  /** Tool requests of orchestrator agents, served beside the message queue. */
  orchestrator: OrchestratorChannel;
  lastSeenAt: number;
  /** Last time liveness was written to the database. */
  lastPersistedAt: number;
  /** Commands already sent on this connection (resent on the next connection if not acked). */
  sent: Set<string>;
  /** Set when a newer connection of the same sandbox replaced this one: it may no longer write. */
  superseded: boolean;
  /** Messages are handled one at a time, in order. */
  queue: Promise<void>;
  /** Reassembles events sent as `event.chunk` parts. */
  chunks: EventChunkAssembler;
  /** UTF-8 bytes reserved by the current unfinished event. */
  chunkBytes: number;
  /** Last UTF-16 code unit, for a surrogate pair split across chunk boundaries. */
  lastChunkCodeUnit: number;
}

/**
 * WebSocket endpoint the runners dial into (`/api/runner`).
 *
 * @remarks
 * Runners always dial out, authenticated by their per-sandbox bearer token;
 * the server never opens connections to sandboxes nor execs into them. All
 * durable state is in Postgres: this class only holds open sockets.
 */
@Injectable()
export class RunnerGateway {
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES });
  private readonly connections = new Map<string, Connection>();
  /**
   * Event ingests in progress per sandbox, whatever connection started them
   * (one replaced, closed or still current): `hello` waits for them (F10).
   */
  private readonly writes = new Map<string, Set<Promise<unknown>>>();
  private chunkBytes = 0;
  private readonly logger: JsonLogger;
  private pingTimer: NodeJS.Timeout | null = null;
  private unsubscribe: (() => void) | null = null;

  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(EVENT_BUS) private readonly bus: EventBus,
    @Inject(SandboxesService) private readonly sandboxes: SandboxesService,
    @Inject(EventLogService) private readonly eventLog: EventLogService,
    @Inject(CommandsService) private readonly commands: CommandsService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(LOGGER) logger: JsonLogger,
    @Inject(ReviewsService) private readonly reviews: ReviewsService,
    @Inject(OrchestratorToolsService) private readonly orchestratorTools: OrchestratorToolsService,
  ) {
    this.logger = logger.child('runner-gateway');
  }

  /**
   * Starts accepting runner connections on the HTTP server's upgrade requests.
   *
   * @param server - The Node HTTP server Nest listens on.
   */
  attach(server: Server): void {
    server.on('upgrade', (request: IncomingMessage, socket: Duplex, head: Buffer) => {
      // The whole handler is caught: any failure (a URL that does not parse,
      // a database error during authentication) closes this socket only.
      this.handleUpgrade(request, socket, head).catch((error: unknown) => {
        this.logger.warn('runner upgrade failed', {
          error: error instanceof Error ? error.message : 'unknown error',
        });
        socket.destroy();
      });
    });
    this.unsubscribe = this.bus.subscribe('sandbox.commands', ({ sandboxId }) => {
      const connection = this.connections.get(sandboxId);
      if (connection?.ready) this.enqueue(connection, () => this.deliverCommands(connection));
    });
    this.pingTimer = setInterval(() => {
      this.pingAll();
    }, PING_INTERVAL_MS);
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
    this.unsubscribe?.();
    for (const connection of this.connections.values()) {
      connection.workspace.close();
      this.resetChunks(connection);
      connection.socket.close(1001, 'server shutting down');
    }
    this.connections.clear();
    this.wss.close();
  }

  private async handleUpgrade(
    request: IncomingMessage,
    socket: Duplex,
    head: Buffer,
  ): Promise<void> {
    // Until `ws` takes over, nobody listens for errors on the raw socket: a
    // client resetting the connection (common after a 401) would otherwise be
    // an uncaught exception that kills the process.
    const onError = (error: Error): void => {
      this.logger.debug('runner upgrade socket error', { error: error.message });
      socket.destroy();
    };
    socket.on('error', onError);
    const path = URL.parse(request.url ?? '/', 'http://localhost')?.pathname;
    if (path !== RUNNER_WS_PATH) {
      socket.destroy();
      return;
    }
    const header = request.headers.authorization ?? '';
    const token = header.startsWith('Bearer ') ? header.slice('Bearer '.length).trim() : '';
    const sandbox =
      token === ''
        ? undefined
        : await this.sandboxes
            .authenticateRunner(token, request.socket.remoteAddress)
            .catch(() => undefined);
    if (sandbox === undefined) {
      socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    this.wss.handleUpgrade(request, socket, head, (ws) => {
      socket.off('error', onError);
      this.onConnection(ws, sandbox.id);
    });
  }

  private onConnection(socket: WebSocket, sandboxId: string): void {
    const previous = this.connections.get(sandboxId);
    if (previous !== undefined) {
      // Fence the old writer first: its queued messages are dropped (F10).
      previous.superseded = true;
      previous.workspace.close();
      this.resetChunks(previous);
      previous.socket.close(4000, 'replaced by a newer connection');
    }
    const connection: Connection = {
      sandboxId,
      socket,
      ready: false,
      capabilities: new Set(),
      workspace: new WorkspaceRequests(),
      orchestrator: new OrchestratorChannel(this.orchestratorTools, sandboxId),
      lastSeenAt: Date.now(),
      lastPersistedAt: 0,
      sent: new Set(),
      superseded: false,
      queue: Promise.resolve(),
      chunks: new EventChunkAssembler(),
      chunkBytes: 0,
      lastChunkCodeUnit: 0,
    };
    this.connections.set(sandboxId, connection);
    this.logger.info('runner connected', { sandboxId });

    const helloTimer = setTimeout(() => {
      if (!connection.ready) this.closeWithError(connection, 'hello_timeout', 'No hello received');
    }, HELLO_TIMEOUT_MS);

    socket.on('pong', () => {
      this.touch(connection);
    });
    socket.on('message', (data, isBinary) => {
      this.touch(connection);
      if (isBinary) {
        this.closeWithError(connection, 'protocol_error', 'Binary frames are not supported');
        return;
      }
      const raw = Buffer.isBuffer(data)
        ? data.toString('utf8')
        : Buffer.from(data as ArrayBuffer).toString('utf8');
      this.enqueue(connection, () => this.handleMessage(connection, raw));
    });
    socket.on('close', () => {
      connection.workspace.close();
      clearTimeout(helloTimer);
      this.resetChunks(connection);
      if (this.connections.get(sandboxId) === connection) {
        this.connections.delete(sandboxId);
        void this.sandboxes.runnerDisconnected(sandboxId).catch((error: unknown) => {
          this.logger.warn('failed to record disconnect', { sandboxId, error: String(error) });
        });
      }
      this.logger.info('runner disconnected', { sandboxId });
    });
    socket.on('error', (error) => {
      this.logger.warn('runner socket error', { sandboxId, error: error.message });
    });
  }

  private async handleMessage(connection: Connection, raw: string): Promise<void> {
    if (!this.isCurrent(connection)) {
      this.logger.debug('dropping a message from an inactive runner connection', {
        sandboxId: connection.sandboxId,
      });
      return;
    }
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
    switch (message.type) {
      case 'hello':
        await this.onHello(connection, message);
        return;
      case 'events':
        await this.ingest(connection, message.sessionId, message.events as SessionEvent[]);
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
      case 'workspace.response':
        connection.workspace.receive(message);
        return;
      case 'orchestrator.request':
        // Not awaited: the answer comes when the request is served.
        connection.orchestrator.receive(message, (response) => {
          this.send(connection, response);
        });
        return;
      case 'command.ack':
        await this.commands.settle(connection.sandboxId, message.commandId, null);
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
      this.eventLog.ingestRunnerEvents(connection.sandboxId, sessionId, events, () =>
        this.isCurrent(connection),
      ),
    );
    if (result.superseded || !this.isCurrent(connection)) return;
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
      this.closeWithError(connection, 'protocol_error', result.rejected);
      return;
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
   * Records an ingest in progress for its sandbox until it settles, so that
   * a later `hello` of that sandbox can wait for it.
   *
   * @param sandboxId - Sandbox of the writing connection.
   * @param write - The ingest, started synchronously by the caller (so a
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
      this.closeWithError(
        connection,
        'protocol_version',
        `Server speaks protocol ${PROTOCOL_VERSION.toString()}, runner ${hello.protocolVersion.toString()}`,
      );
      return;
    }
    if (hello.sandboxId !== connection.sandboxId) {
      this.closeWithError(connection, 'unauthorized', 'Token does not belong to this sandbox');
      return;
    }
    // An ingest started by an earlier connection of this sandbox (replaced,
    // or already closed) may still be committing or rolling back: the
    // watermarks are read once every one of them is done (F10). No new one
    // can start meanwhile: only the current connection's messages are
    // handled, and this hello is its first.
    await Promise.allSettled([...(this.writes.get(connection.sandboxId) ?? [])]);
    if (!this.isCurrent(connection)) return;
    const sessions = await this.db
      .selectFrom('sessions')
      .select(['id', 'status', 'last_seq', 'role'])
      .where('sandbox_id', '=', connection.sandboxId)
      .execute();
    const live = sessions.filter((session) => !isTerminalSessionStatus(session.status));
    const liveIds = new Set(live.map((session) => session.id));
    const closed = hello.sessions
      .map((session) => session.sessionId)
      .filter((sessionId) => !liveIds.has(sessionId));
    const capabilities = RUNNER_CAPABILITIES.filter((capability) =>
      hello.capabilities?.includes(capability),
    );
    const connected = await this.trackWrite(
      connection.sandboxId,
      this.sandboxes.runnerConnected(connection.sandboxId, capabilities),
    );
    if (!this.isCurrent(connection)) return;
    if (!connected) {
      this.closeWithError(connection, 'unauthorized', 'The sandbox no longer accepts runners');
      return;
    }
    connection.capabilities = new Set(capabilities);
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
    });
    connection.ready = true;
    await this.deliverCommands(connection);
  }

  private async deliverCommands(connection: Connection): Promise<void> {
    if (connection.socket.readyState !== connection.socket.OPEN) return;
    const pending = await this.commands.pending(connection.sandboxId);
    if (!this.isCurrent(connection)) return;
    const supports = (capability: RunnerCapability): boolean =>
      connection.capabilities.has(capability);
    for (const command of pending) {
      if (connection.sent.has(command.commandId)) continue;
      connection.sent.add(command.commandId);
      switch (command.kind) {
        case 'session.configure':
        case 'session.cancel_prompt':
          if (
            !supports(command.kind) ||
            (command.kind === 'session.configure' &&
              command.approvalMode !== undefined &&
              !supports('approval_modes'))
          ) {
            await this.commands.settle(
              connection.sandboxId,
              command.commandId,
              'Runner does not support requested settings or command',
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
          } else if (command.source !== undefined) {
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
              const dispatched = await this.reviews.dispatchPrompt(
                command,
                connection.sandboxId,
                () => {
                  if (this.isCurrent(connection))
                    this.send(connection, { type: 'command', command });
                },
              );
              if (!this.isCurrent(connection)) return;
              if (!dispatched) {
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
        case 'session.attach':
          if (!supports('session.configure')) {
            delete command.model;
            delete command.effort;
            delete command.approvalMode;
          } else if (!supports('approval_modes')) {
            delete command.approvalMode;
          }
          if (!supports('git.branches')) {
            delete command.branch;
            delete command.baseBranch;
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
      if (!this.isCurrent(connection)) return;
      this.send(connection, { type: 'command', command });
    }
  }

  private async rejectCommand(
    connection: Connection,
    commandId: string,
    reason: string,
  ): Promise<boolean> {
    const ended = await this.trackWrite(
      connection.sandboxId,
      this.sandboxes.failWorkerStart(connection.sandboxId, commandId, reason, () =>
        this.isCurrent(connection),
      ),
    );
    if (this.isCurrent(connection)) {
      if (ended) {
        this.closeWithError(connection, 'protocol_error', 'The worker’s initial prompt failed');
      } else {
        await this.commands.settle(connection.sandboxId, commandId, secrets.redact(reason));
      }
    }
    return ended;
  }

  private enqueue(connection: Connection, task: () => Promise<void>): void {
    connection.queue = connection.queue.then(task).catch((error: unknown) => {
      this.logger.error('runner message handling failed', {
        sandboxId: connection.sandboxId,
        error: String(error),
      });
      // The runner resends unacked events and commands after reconnecting.
      connection.superseded = true;
      this.resetChunks(connection);
      connection.socket.close(1011, 'internal error');
    });
  }

  private send(connection: Connection, message: ServerMessage): void {
    if (connection.socket.readyState === connection.socket.OPEN) {
      connection.socket.send(JSON.stringify(message));
    }
  }

  private closeWithError(connection: Connection, code: string, message: string): void {
    connection.superseded = true;
    this.resetChunks(connection);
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
      void this.sandboxes.runnerSeen(connection.sandboxId).catch(() => undefined);
    }
  }

  private pingAll(): void {
    const now = Date.now();
    for (const connection of this.connections.values()) {
      if (now - connection.lastSeenAt > DEAD_AFTER_MS) {
        this.logger.warn('runner unresponsive; terminating', { sandboxId: connection.sandboxId });
        connection.socket.terminate();
        continue;
      }
      connection.socket.ping();
    }
  }
}
