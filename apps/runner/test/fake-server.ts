/**
 * In-process fake of the server side of the runner WebSocket, for tests.
 *
 * It behaves like the real server where it matters: bearer token check,
 * `welcome` with what it stored, idempotent storage by (sessionId, seq),
 * cumulative acks after "commit", commands resent on every connection until
 * acked. It can also misbehave on purpose: receive events without committing
 * them (crash before commit), stay silent (no pings), forget acks.
 */
import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  type AgentCredentialRequest,
  type BrowserRequest,
  type BrowserRpcResult,
  EventChunkAssembler,
  MAX_FRAME_BYTES,
  parseRunnerMessage,
  PROTOCOL_VERSION,
  RUNNER_WS_PATH,
  type OrchestratorRequestMessage,
  type OrchestratorResponseMessage,
  type RunnerCommand,
  type RunnerEnvironmentRequest,
  type RunnerMessage,
  type ServerMessage,
  type SessionEvent,
} from '@app/protocol';
import { WebSocket, WebSocketServer } from 'ws';

// Body of a git credential request, as the runner sent it.
export interface CredentialRequestBody {
  repositoryId?: string;
  cli?: 'github' | 'gitlab';
  requestId: string;
  operation: 'fetch' | 'push';
  repoUrl: string;
  fresh?: boolean;
}

export interface CredentialRequestRecord {
  sessionId: string;
  // Whether the runner token was right.
  authorized: boolean;
  body: CredentialRequestBody;
}

export interface CredentialAnswer {
  status: number;
  body: unknown;
}

// Answers the git credential route for a session.
export type CredentialHandler = (
  sessionId: string,
  body: CredentialRequestBody,
) => CredentialAnswer | Promise<CredentialAnswer>;

export interface CommandRecord {
  command: RunnerCommand;
  // Pending commands are (re)sent on every connection.
  status: 'pending' | 'acked' | 'rejected';
  acks: number;
  rejects: number;
  rejectMessage: string | null;
  deliveries: number;
}

/**
 * The fake server's "database": survives FakeServer restarts when passed to
 * the next instance.
 */
export class ServerStorage {
  readonly events = new Map<string, Map<number, SessionEvent>>();
  readonly commands = new Map<string, CommandRecord>();
  readonly closed = new Set<string>();
  // Event receipts of a (sessionId, seq) already stored.
  duplicateReceipts = 0;
  // Event receipts whose seq was beyond the next expected one.
  gapReceipts = 0;
  // Events received for a session after it was closed (in flight, or a runner bug).
  closedReceipts = 0;
  // Frames that failed validation.
  readonly protocolErrors: string[] = [];
  // Every hello received.
  readonly hellos: Extract<RunnerMessage, { type: 'hello' }>[] = [];
  // Git credential requests received, in order (never the token answered).
  readonly credentialRequests: CredentialRequestRecord[] = [];
  // Answers the git credential route; null: the route does not exist (a
  // plain 404, like a server that predates it).
  credentialHandler: CredentialHandler | null = null;
  // When absent, the upload route falls through to the legacy 404.
  artifactHandler?: (request: IncomingMessage, response: ServerResponse) => Promise<void>;
  attachmentHandler?: (request: IncomingMessage, response: ServerResponse) => void | Promise<void>;
  readonly environmentRequests: Array<{
    sessionId: string;
    authorized: boolean;
    body: RunnerEnvironmentRequest;
  }> = [];
  environmentHandler?: (
    sessionId: string,
    body: RunnerEnvironmentRequest,
  ) => CredentialAnswer | Promise<CredentialAnswer>;
  // Agent credential requests received, in order (never the credential answered).
  readonly agentCredentialRequests: Array<{
    sessionId: string;
    authorized: boolean;
    body: AgentCredentialRequest;
  }> = [];
  // Answers the agent credential route; absent: no credential (a session
  // whose driver needs none), as the real server answers.
  agentCredentialHandler?: (
    sessionId: string,
    body: AgentCredentialRequest,
  ) => CredentialAnswer | Promise<CredentialAnswer>;
  readonly orchestratorRequests: OrchestratorRequestMessage[] = [];
  orchestratorHandler?: (
    request: OrchestratorRequestMessage,
    send: (response: OrchestratorResponseMessage) => void,
  ) => void;

  // Seeds a session with its server-written `session.created` (seq 1), like the real server.
  createSession(sessionId: string, sandboxId: string): void {
    const events = new Map<number, SessionEvent>();
    events.set(1, {
      seq: 1,
      type: 'session.created',
      payload: { name: 'test', repoUrl: null, driver: 'fake', sandboxId },
      ts: new Date().toISOString(),
    });
    this.events.set(sessionId, events);
  }

  // Highest seq stored without a gap from 1.
  lastContiguous(sessionId: string): number {
    const events = this.events.get(sessionId);
    if (!events) return 0;
    let seq = 0;
    while (events.has(seq + 1)) seq += 1;
    return seq;
  }

  // Stored events of a session, in seq order.
  list(sessionId: string): SessionEvent[] {
    return [...(this.events.get(sessionId)?.values() ?? [])].sort((a, b) => a.seq - b.seq);
  }

  // Stored events of one type.
  ofType<T extends SessionEvent['type']>(
    sessionId: string,
    type: T,
  ): Extract<SessionEvent, { type: T }>[] {
    return this.list(sessionId).filter(
      (event): event is Extract<SessionEvent, { type: T }> => event.type === type,
    );
  }

  // Marks an acked command pending again, as if the ack was lost before commit.
  forgetAck(commandId: string): void {
    const record = this.commands.get(commandId);
    if (record) record.status = 'pending';
  }

  // Simulates a database restored from a backup: drops every event above `seq`.
  truncate(sessionId: string, seq: number): void {
    const events = this.events.get(sessionId);
    if (!events) return;
    for (const key of [...events.keys()]) if (key > seq) events.delete(key);
  }
}

export interface FakeServerOptions {
  storage: ServerStorage;
  token: string;
  sandboxId: string;
  // Listen on this port (restart on the same port); random when absent.
  port?: number;
  // Mount the runner routes under this prefix, as a reverse proxy would.
  pathPrefix?: string;
  // Ping interval; 0 disables pings.
  pingIntervalMs?: number;
  // When false, events are received but neither stored nor acked.
  commitEvents?: boolean;
  // When true, the server never answers hello (and sends nothing).
  silent?: boolean;
}

export class FakeServer {
  // Toggle to simulate a server that receives events but crashes before committing.
  commitEvents: boolean;
  // When true, acks of committed events are held until releaseAcks() (a slow commit).
  holdAcks = false;
  // Opt in to the receipt exchange; the default represents an older server.
  commandReceipts = false;
  // Opt in so legacy-server tests keep their original activity stream.
  workerUpdates = false;
  // Starts turns only after this HTTP handler admits them.
  turnAdmission?: (sessionId: string, command: { commandId: string; throughSeq: number }) => number;

  // Simulates a settlement committed just before losing the response.
  holdReceiptConfirmations = false;
  private readonly heldAcks: { ws: WebSocket; message: ServerMessage }[] = [];
  // Events received while not committing.
  uncommittedReceipts = 0;
  // Every event received by this instance, committed or not, in arrival order.
  readonly received: SessionEvent[] = [];
  // Number of accepted WebSocket connections.
  connections = 0;
  // Upgrade requests refused for a bad token.
  unauthorized = 0;
  // Binary frames received (browser frames), in arrival order.
  readonly binaryFrames: Uint8Array[] = [];
  // Results of browser requests, by request id.
  readonly browserResponses = new Map<string, BrowserRpcResult>();
  private readonly sockets = new Set<WebSocket>();
  private readonly welcomed = new Set<WebSocket>();
  private readonly receiptSockets = new Set<WebSocket>();
  private readonly assemblers = new Map<WebSocket, EventChunkAssembler>();
  private pingTimer: NodeJS.Timeout | null = null;

  private constructor(
    private readonly options: FakeServerOptions,
    private readonly http: Server,
    private readonly wss: WebSocketServer,
  ) {
    this.commitEvents = options.commitEvents ?? true;
  }

  static async start(options: FakeServerOptions): Promise<FakeServer> {
    const http = createServer();
    // Same frame limit as the real server, so oversized frames fail here too.
    const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES });
    const server = new FakeServer(options, http, wss);
    http.on('request', (req, res) => {
      void server.onHttpRequest(req, res);
    });
    http.on('upgrade', (req, socket, head) => {
      // A refused client may reset the connection: never leave the error unhandled.
      socket.on('error', () => socket.destroy());
      if (
        req.url !== `${server.pathPrefix}${RUNNER_WS_PATH}` ||
        req.headers.authorization !== `Bearer ${options.token}`
      ) {
        server.unauthorized += 1;
        socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        server.onConnection(ws);
      });
    });
    await new Promise<void>((resolve, reject) => {
      http.once('error', reject);
      http.listen(options.port ?? 0, '127.0.0.1', () => {
        resolve();
      });
    });
    const interval = options.pingIntervalMs ?? 15_000;
    if (interval > 0) {
      server.pingTimer = setInterval(() => {
        for (const ws of server.sockets) ws.ping();
      }, interval);
    }
    return server;
  }

  get storage(): ServerStorage {
    return this.options.storage;
  }

  get port(): number {
    return (this.http.address() as AddressInfo).port;
  }

  get url(): string {
    return `ws://127.0.0.1:${this.port}${this.pathPrefix}`;
  }

  get pathPrefix(): string {
    return this.options.pathPrefix ?? '';
  }

  // Number of currently open sockets that received a welcome.
  get welcomedCount(): number {
    return this.welcomed.size;
  }

  // Stores a command and sends it to every welcomed runner.
  sendCommand(command: RunnerCommand): void {
    let record = this.storage.commands.get(command.commandId);
    if (!record) {
      record = {
        command,
        status: 'pending',
        acks: 0,
        rejects: 0,
        rejectMessage: null,
        deliveries: 0,
      };
      this.storage.commands.set(command.commandId, record);
    }
    if (command.kind === 'session.attach' && !this.storage.events.has(command.sessionId)) {
      this.storage.createSession(command.sessionId, this.options.sandboxId);
    }
    for (const ws of this.welcomed) this.deliver(ws, record);
  }

  // Sends a browser request to every welcomed runner; returns its request id.
  sendBrowserRequest(sessionId: string, request: BrowserRequest): string {
    const requestId = randomUUID();
    for (const ws of this.welcomed) {
      this.sendTo(ws, { type: 'browser.request', requestId, sessionId, request });
    }
    return requestId;
  }

  // Sends a browser request and waits for the runner's response.
  async browser(
    sessionId: string,
    request: BrowserRequest,
    timeoutMs = 20_000,
  ): Promise<BrowserRpcResult> {
    const requestId = this.sendBrowserRequest(sessionId, request);
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const result = this.browserResponses.get(requestId);
      if (result !== undefined) return result;
      if (Date.now() > deadline) throw new Error(`No browser.response for ${request.op}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  // Sends the same command frame again, regardless of its status (duplicate delivery).
  redeliver(commandId: string): void {
    const record = this.storage.commands.get(commandId);
    if (!record) throw new Error(`unknown command ${commandId}`);
    for (const ws of this.welcomed) this.deliver(ws, record);
  }

  // Marks a session terminal and tells connected runners.
  closeSession(sessionId: string, reason: string): void {
    this.storage.closed.add(sessionId);
    for (const ws of this.welcomed) this.sendTo(ws, { type: 'session.closed', sessionId, reason });
  }

  // Sends the acks held while holdAcks was true, in order, and stops holding.
  releaseAcks(): void {
    this.holdAcks = false;
    for (const { ws, message } of this.heldAcks.splice(0)) this.sendTo(ws, message);
  }

  // Abruptly terminates every connection (the server keeps listening).
  killConnections(): void {
    for (const ws of this.sockets) ws.terminate();
  }

  // Stops the server: terminates connections and stops listening.
  async close(): Promise<void> {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.killConnections();
    this.wss.close();
    await new Promise<void>((resolve) => {
      this.http.close(() => {
        resolve();
      });
      this.http.closeAllConnections();
    });
  }

  private async onHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = req.url ?? '';
    const route = url.startsWith(`${this.pathPrefix}/`) ? url.slice(this.pathPrefix.length) : '';
    if (
      req.method === 'GET' &&
      /^\/api\/runner\/sessions\/[^/]+\/attachments\/[^/]+$/.test(route) &&
      this.storage.attachmentHandler !== undefined
    ) {
      try {
        await this.storage.attachmentHandler(req, res);
      } catch {
        res.destroy();
      }
      return;
    }
    if (
      req.method === 'POST' &&
      /^\/api\/runner\/sessions\/[^/]+\/artifacts\?/.test(route) &&
      this.storage.artifactHandler !== undefined
    ) {
      try {
        await this.storage.artifactHandler(req, res);
      } catch {
        res.destroy();
      }
      return;
    }
    const match = /^\/api\/runner\/sessions\/([^/]+)\/git-credential$/.exec(route);
    const handler = this.storage.credentialHandler;
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const admission = /^\/api\/runner\/sessions\/([^/]+)\/turn-admission$/.exec(route);
    if (admission && req.method === 'POST' && this.turnAdmission !== undefined) {
      const authorized = req.headers.authorization === `Bearer ${this.options.token}`;
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        commandId: string;
        throughSeq: number;
      };
      res.writeHead(authorized ? this.turnAdmission(admission[1]!, body) : 401).end();
      return;
    }
    const agentCredential = /^\/api\/runner\/sessions\/([^/]+)\/agent-credential$/.exec(route);
    if (agentCredential && req.method === 'POST') {
      const sessionId = agentCredential[1]!;
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as AgentCredentialRequest;
      const authorized = req.headers.authorization === `Bearer ${this.options.token}`;
      this.storage.agentCredentialRequests.push({ sessionId, authorized, body });
      const answer = !authorized
        ? {
            status: 401,
            body: {
              statusCode: 401,
              error: 'Unauthorized',
              message: 'Missing or invalid runner token',
              code: 'unauthorized',
              requestId: body.requestId,
            },
          }
        : this.storage.agentCredentialHandler === undefined
          ? { status: 200, body: { requestId: body.requestId, sealed: null } }
          : await this.storage.agentCredentialHandler(sessionId, body);
      res
        .writeHead(answer.status, {
          'content-type': 'application/json',
          'cache-control': 'no-store',
        })
        .end(JSON.stringify(answer.body));
      return;
    }
    const environment = /^\/api\/runner\/sessions\/([^/]+)\/environment$/.exec(route);
    if (environment && req.method === 'POST') {
      const sessionId = environment[1]!;
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as RunnerEnvironmentRequest;
      const authorized = req.headers.authorization === `Bearer ${this.options.token}`;
      this.storage.environmentRequests.push({ sessionId, authorized, body });
      const answer =
        this.storage.environmentHandler === undefined
          ? {
              status: 404,
              body: { statusCode: 404, message: `Cannot POST ${route}`, error: 'Not Found' },
            }
          : authorized
            ? await this.storage.environmentHandler(sessionId, body)
            : {
                status: 401,
                body: { statusCode: 401, code: 'unauthorized', requestId: body.requestId },
              };
      res
        .writeHead(answer.status, {
          'content-type': 'application/json',
          'cache-control': 'no-store',
        })
        .end(JSON.stringify(answer.body));
      return;
    }
    if (!match || req.method !== 'POST' || handler === null) {
      res.writeHead(404, { 'content-type': 'text/plain' }).end('Not Found');
      return;
    }
    const sessionId = match[1]!;
    let body: CredentialRequestBody;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as CredentialRequestBody;
    } catch {
      res.writeHead(400).end();
      return;
    }
    const authorized = req.headers.authorization === `Bearer ${this.options.token}`;
    this.storage.credentialRequests.push({ sessionId, authorized, body });
    const answer: CredentialAnswer = authorized
      ? await handler(sessionId, body)
      : {
          status: 401,
          body: {
            statusCode: 401,
            error: 'Unauthorized',
            message: 'Invalid runner token',
            code: 'unauthorized',
            requestId: body.requestId,
            retryAt: null,
          },
        };
    res
      .writeHead(answer.status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      .end(JSON.stringify(answer.body));
  }

  private onConnection(ws: WebSocket): void {
    this.connections += 1;
    this.sockets.add(ws);
    ws.on('close', () => {
      this.sockets.delete(ws);
      this.welcomed.delete(ws);
      this.receiptSockets.delete(ws);
    });
    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        this.binaryFrames.push(new Uint8Array(data as Buffer));
        return;
      }
      let message: RunnerMessage;
      try {
        message = parseRunnerMessage((data as Buffer).toString('utf8'));
      } catch (error) {
        this.storage.protocolErrors.push(error instanceof Error ? error.message : String(error));
        return;
      }
      this.onMessage(ws, message);
    });
  }

  private onMessage(ws: WebSocket, message: RunnerMessage): void {
    const { storage } = this;
    switch (message.type) {
      case 'orchestrator.request':
        storage.orchestratorRequests.push(message);
        storage.orchestratorHandler?.(message, (response) => {
          this.sendTo(ws, response);
        });
        return;
      case 'hello': {
        storage.hellos.push(message);
        if (this.options.silent) return;
        if (message.protocolVersion !== PROTOCOL_VERSION) {
          this.sendTo(ws, { type: 'error', code: 'protocol', message: 'bad version' });
          ws.close();
          return;
        }
        const known = message.sessions.map((s) => s.sessionId);
        const commandReceipts =
          this.commandReceipts && message.capabilities?.includes('command.receipts') === true;
        if (commandReceipts) this.receiptSockets.add(ws);
        this.sendTo(ws, {
          type: 'welcome',
          protocolVersion: PROTOCOL_VERSION,
          sandboxId: this.options.sandboxId,
          acked: [...storage.events.keys()]
            .filter((id) => !storage.closed.has(id))
            .map((sessionId) => ({ sessionId, lastSeq: storage.lastContiguous(sessionId) })),
          closed: known.filter((id) => storage.closed.has(id)),
          ...(commandReceipts ? { commandReceipts: true } : {}),
          ...(this.workerUpdates ? { workerUpdates: true } : {}),
          ...(this.turnAdmission === undefined ? {} : { turnAdmission: true }),
        });
        this.welcomed.add(ws);
        for (const record of storage.commands.values()) {
          if (record.status === 'pending') this.deliver(ws, record);
        }
        return;
      }
      case 'event.chunk': {
        let assembler = this.assemblers.get(ws);
        if (!assembler) {
          assembler = new EventChunkAssembler();
          this.assemblers.set(ws, assembler);
        }
        let event: SessionEvent | null;
        try {
          event = assembler.add(message);
        } catch (error) {
          storage.protocolErrors.push(error instanceof Error ? error.message : String(error));
          return;
        }
        if (event !== null) {
          this.onMessage(ws, { type: 'events', sessionId: message.sessionId, events: [event] });
        }
        return;
      }
      case 'worker.update':
        this.onMessage(ws, {
          type: 'events',
          sessionId: message.sessionId,
          events: [message.event],
        });
        return;
      case 'events': {
        if (storage.closed.has(message.sessionId)) {
          storage.closedReceipts += message.events.length;
          return;
        }
        let previous: number | null = null;
        for (const event of message.events) {
          if (previous !== null && event.seq !== previous + 1) {
            storage.protocolErrors.push(`non-consecutive frame at seq ${event.seq}`);
          }
          previous = event.seq;
        }
        this.received.push(...(message.events as SessionEvent[]));
        if (!this.commitEvents) {
          this.uncommittedReceipts += message.events.length;
          return;
        }
        let events = storage.events.get(message.sessionId);
        if (!events) {
          events = new Map();
          storage.events.set(message.sessionId, events);
        }
        for (const event of message.events) {
          if (events.has(event.seq)) {
            storage.duplicateReceipts += 1;
            continue;
          }
          if (event.seq > storage.lastContiguous(message.sessionId) + 1) storage.gapReceipts += 1;
          events.set(event.seq, event as SessionEvent);
        }
        const ack: ServerMessage = {
          type: 'ack',
          sessionId: message.sessionId,
          upToSeq: storage.lastContiguous(message.sessionId),
        };
        if (this.holdAcks) this.heldAcks.push({ ws, message: ack });
        else this.sendTo(ws, ack);
        return;
      }
      case 'command.ack': {
        const record = storage.commands.get(message.commandId);
        if (record) {
          record.acks += 1;
          record.status = 'acked';
          this.confirmReceipts(ws, [message.commandId]);
        }
        return;
      }
      case 'command.receipts':
        this.confirmReceipts(ws, message.commandIds);
        return;
      case 'command.reject': {
        const record = storage.commands.get(message.commandId);
        if (record) {
          record.rejects += 1;
          record.status = 'rejected';
          record.rejectMessage = message.message;
        }
        return;
      }
      case 'browser.response':
        this.browserResponses.set(message.requestId, message.result);
        return;
    }
  }

  private confirmReceipts(ws: WebSocket, ids: string[]): void {
    if (!this.receiptSockets.has(ws) || this.holdReceiptConfirmations) return;
    for (const id of ids) {
      const record = this.storage.commands.get(id);
      if (record && record.status !== 'pending') {
        this.sendTo(ws, {
          type: 'command.settled',
          sessionId: record.command.sessionId,
          commandIds: [id],
        });
      }
    }
  }

  private deliver(ws: WebSocket, record: CommandRecord): void {
    record.deliveries += 1;
    this.sendTo(ws, { type: 'command', command: record.command });
  }

  private sendTo(ws: WebSocket, message: ServerMessage): void {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
  }
}
