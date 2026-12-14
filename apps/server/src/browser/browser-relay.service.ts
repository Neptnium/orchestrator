import { isOwnOrigin } from '../common/request-origin.js';
import { StreamLimits } from '../streams/stream-limits.service.js';
import { idleAuthorization } from '../streams/idle-authorization.js';
import { OrganizationAccess, routeAction } from '../organizations/organization-access.js';
import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import type { TLSSocket } from 'node:tls';
import { Inject, Injectable, HttpException, type OnModuleDestroy } from '@nestjs/common';
import {
  canSendBrowserFrame,
  decodeBrowserFrame,
  isTerminalSessionStatus,
  MAX_BROWSER_VIEWERS_PER_SESSION,
  type BrowserCommand,
  type BrowserError,
  type BrowserFrameMeta,
  type BrowserRequest,
  type BrowserRpcResult,
  type BrowserViewerMessage,
  type RunnerMessage,
  type SessionDetail,
} from '@app/protocol';
import { type WebSocket, WebSocketServer } from 'ws';
import { AuthService, SESSION_COOKIE } from '../auth/auth.service.js';
import { EVENT_BUS, type EventBus } from '../bus/event-bus.js';
import { JsonLogger, LOGGER } from '../common/logger.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { type FrameDropReason, Metrics } from '../observability/metrics.js';
import { proxyUpgrade } from '../instances/forwarding.js';
import { SandboxesService } from '../sandboxes/sandboxes.service.js';
import { RunnerForwarding } from '../instances/runner-forwarding.service.js';
import { RunnerGateway } from '../runner-gateway/runner-gateway.js';
import type { RunnerLink } from '../runner-gateway/runner-link.js';
import { SessionsService } from '../sessions/sessions.service.js';
import { BrowserRequests } from './browser-requests.js';
import { FrameRateLimiter } from './frame-rate-limiter.js';
import { cookieValue, isViewerStreamPath, viewerStreamSession } from './viewer-request.js';

/** The server pings every viewer this often; one that did not answer the previous ping is dropped. */
const VIEWER_PING_MS = 15_000;
/** The login poll interval and the minimum age of a stalled check. */
const AUTH_POLL_MS = 1000;
/** How often the server rechecks that watched sessions still exist, in case a bus signal was lost. */
const SAFETY_POLL_MS = 10_000;
/** Largest message a viewer may send. It has nothing to send: more closes its socket. */
const VIEWER_MAX_PAYLOAD_BYTES = 1024;
/** How often the frames a stream's rate cap dropped are logged, at most: one line per stream. */
const DROPPED_FRAMES_LOG_MS = 10_000;

/** Answer of an instance that does not hold the runner's socket, or while the runner is away. */
const RUNNER_UNAVAILABLE: BrowserError = {
  code: 'runner_unavailable',
  message: 'No runner of this session is connected to this server',
};
/** Answer for a runner that did not announce the `browser` capability. */
const UNSUPPORTED: BrowserError = {
  code: 'unsupported',
  message: 'The runner of this session has no browser',
};
/** Answer for a session that ended. */
const SESSION_CLOSED: BrowserError = { code: 'session_closed', message: 'The session ended' };

/** The part of a session the relay needs; a `SessionDetail` the caller authorized. */
export type WatchedSession = Pick<SessionDetail, 'id' | 'sandboxId' | 'status'> &
  Partial<Pick<SessionDetail, 'projectId'>>;

/** One open viewer stream. */
interface Viewer {
  socket: WebSocket;
  userId: string;
  /** Login cookie it was opened with, rechecked while it is open. */
  token: string;
  /** False from a ping until its pong. */
  alive: boolean;
  /** Monotonic start time of the current login check, or null when idle. */
  checkStartedAt: number | null;
  /** Stops frames until a signaled project access change has been checked. */
  accessPaused: boolean;
  /** An access signal landed during an earlier authorization read. */
  checkAgain?: boolean;
}

/** A session somebody is watching. Exists only while it has a viewer: nothing outlives them. */
interface Watch {
  sessionId: string;
  projectId: string | null | undefined;
  sandboxId: string | null;
  viewers: Set<Viewer>;
  /** Connection the stream was started on. */
  link: RunnerLink | null;
  /** Stream the runner accepted; null before, and while the runner is away. */
  streamId: string | null;
  /** Stream whose `screencast_start` waits for its answer. */
  starting: string | null;
  /** Latest frame of the stream, for a viewer who joins a page that does not change. */
  latest: Uint8Array | null;
  /**
   * Rate cap of its frames. One per watched session, kept across the streams
   * started for it: a runner that reconnects does not get a fresh allowance.
   */
  rate: FrameRateLimiter;
}

/**
 * The live browser on the server: forwards a user's commands to the session's
 * runner, and relays the frames the runner sends to the viewers of that
 * session.
 *
 * @remarks
 * - **Frames never touch Postgres, the BlobStore, the EventBus or a log.**
 *   They arrive as binary frames on the runner's WebSocket, are checked, and
 *   leave unchanged on each viewer's WebSocket. One frame per watched
 *   session is kept in memory, and only while it has a viewer.
 * - **Frames flow only while somebody watches.** The first viewer of a
 *   session makes the server send `screencast_start`; the last one leaving,
 *   `screencast_stop`.
 * - **A runner cannot make the server relay more than a cap.** Every frame
 *   of a stream is charged to a rate cap of frames and bytes per second
 *   (`ORCH_BROWSER_RELAY_MAX_*`, see {@link FrameRateLimiter}) when it is
 *   relayed: on arrival, or for the one picture kept while a stream starts,
 *   when `ready` is sent. The excess is dropped (and not kept), never
 *   queued, and counted in a log line at most every ten seconds per stream.
 * - **A slow viewer drops frames, alone.** A frame is written to a viewer
 *   only while its socket has room (`canSendBrowserFrame`); the others get
 *   every frame, at once.
 * - **Several servers.** Everything here is the memory of the server that
 *   holds the runner's socket. Another server hands a viewer's upgrade over
 *   to it (`proxyUpgrade`) and forwards commands (`RunnerForwarding`); that
 *   server authenticates them again. A watch whose runner came back on
 *   another server ends with `runner_unavailable`, and the viewer's retry
 *   reaches the new one. Frames never cross the EventBus.
 */
@Injectable()
export class BrowserRelay implements OnModuleDestroy {
  private readonly wss = new WebSocketServer({
    noServer: true,
    maxPayload: VIEWER_MAX_PAYLOAD_BYTES,
  });
  private readonly watches = new Map<string, Watch>();
  /** Requests waiting on each runner connection. */
  private readonly requests = new WeakMap<RunnerLink, BrowserRequests>();
  /** Connections on which a stream was started: a binary frame is expected there. */
  private readonly streaming = new WeakSet<RunnerLink>();
  /** Viewers handed over to the server holding their runner: closed when this one stops. */
  private readonly forwarded = new Set<() => void>();
  private readonly timers: NodeJS.Timeout[];
  private readonly unsubscribe: () => void;
  private readonly unsubscribeAccess: () => void;
  private readonly logger: JsonLogger;

  constructor(
    @Inject(RunnerGateway) private readonly gateway: RunnerGateway,
    @Inject(AuthService) private readonly auth: AuthService,
    @Inject(OrganizationAccess) private readonly organizations: OrganizationAccess,
    @Inject(SessionsService) private readonly sessions: SessionsService,
    @Inject(SandboxesService) private readonly sandboxes: SandboxesService,
    @Inject(EVENT_BUS) bus: EventBus,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(RunnerForwarding) private readonly forwarding: RunnerForwarding,
    @Inject(LOGGER) logger: JsonLogger,
    @Inject(Metrics) private readonly metrics: Metrics,
    @Inject(StreamLimits) private readonly limits: StreamLimits,
  ) {
    this.logger = logger.child('browser');
    gateway.listen({
      ready: (link) => {
        this.onRunnerReady(link);
      },
      closed: (link) => {
        this.onRunnerClosed(link);
      },
      message: (link, message) => {
        this.onRunnerMessage(link, message);
      },
      binary: (link, data) => this.onFrame(link, data),
      upgrade: (request, socket, head) => this.upgrade(request, socket, head),
    });
    // A signal only: the session is read again from Postgres.
    this.unsubscribe = bus.subscribe('session.changed', ({ sessionId }) => {
      if (this.watches.has(sessionId)) void this.checkSession(sessionId);
    });
    this.unsubscribeAccess = bus.subscribe('project.access_changed', ({ projectId }) => {
      for (const watch of this.watches.values()) {
        if (watch.projectId === null) continue;
        if (projectId !== null && watch.projectId !== undefined && watch.projectId !== projectId)
          continue;
        for (const viewer of watch.viewers) {
          viewer.accessPaused = true;
          if (viewer.checkStartedAt !== null) viewer.checkAgain = true;
          else this.checkViewer(watch, viewer);
        }
      }
    });
    this.timers = [
      setInterval(() => {
        this.pingViewers();
      }, VIEWER_PING_MS),
      setInterval(() => {
        this.checkLogins();
      }, AUTH_POLL_MS),
      setInterval(() => {
        for (const sessionId of this.watches.keys()) void this.checkSession(sessionId);
      }, SAFETY_POLL_MS),
      setInterval(() => {
        for (const watch of this.watches.values()) this.reportDropped(watch);
      }, DROPPED_FRAMES_LOG_MS),
    ];
    for (const timer of this.timers) timer.unref();
  }

  /**
   * Counts the viewers of a session's browser on this instance.
   *
   * @param sessionId - Session id.
   * @returns The number of open viewer streams.
   */
  viewerCount(sessionId: string): number {
    return this.watches.get(sessionId)?.viewers.size ?? 0;
  }

  /**
   * Forwards a command of the Browser panel to the session's runner and
   * waits for its answer.
   *
   * @param session - The session, already authorized for the caller.
   * @param command - The validated command.
   * @returns `ok`, or the error: the runner's, or this server's
   *   (`session_closed`, `runner_unavailable`, `unsupported`, `busy`, `timeout`).
   */
  command(session: WatchedSession, command: BrowserCommand): Promise<BrowserRpcResult> {
    const routed = this.route(session);
    if ('error' in routed) return Promise.resolve({ status: 'error', error: routed.error });
    return this.send(routed.link, session.id, command);
  }

  /** Closes every viewer stream, the forwarded ones included, and stops the timers. */
  onModuleDestroy(): void {
    for (const timer of this.timers) clearInterval(timer);
    this.unsubscribe();
    this.unsubscribeAccess();
    for (const close of this.forwarded) close();
    this.forwarded.clear();
    for (const watch of this.watches.values()) {
      for (const viewer of watch.viewers) viewer.socket.close(1001, 'server shutting down');
    }
    this.watches.clear();
    this.wss.close();
  }

  /**
   * Finds the runner connection of a session, or says why it cannot be used.
   *
   * @param session - The session.
   * @returns The connection, or the error to answer.
   */
  private route(session: WatchedSession): { link: RunnerLink } | { error: BrowserError } {
    if (isTerminalSessionStatus(session.status)) return { error: SESSION_CLOSED };
    const link = this.gateway.linkOf(session.sandboxId);
    if (link === null) return { error: RUNNER_UNAVAILABLE };
    if (!link.has('browser')) return { error: UNSUPPORTED };
    return { link };
  }

  /**
   * Sends a browser request on a runner connection and waits for its answer.
   *
   * @param link - The connection.
   * @param sessionId - Session whose browser is meant.
   * @param request - The request.
   * @returns The result; never rejects.
   */
  private send(
    link: RunnerLink,
    sessionId: string,
    request: BrowserRequest,
  ): Promise<BrowserRpcResult> {
    let requests = this.requests.get(link);
    if (requests === undefined) {
      requests = new BrowserRequests();
      this.requests.set(link, requests);
    }
    return requests.request(sessionId, request, (message) => link.send(message));
  }

  /**
   * A runner was welcomed: the sessions of its sandbox that have viewers get
   * a new stream, on this connection.
   *
   * @param link - The runner's connection.
   */
  private onRunnerReady(link: RunnerLink): void {
    for (const watch of this.watches.values()) {
      if (watch.sandboxId === link.sandboxId && watch.link !== link)
        this.detached(this.start(watch));
    }
  }

  /**
   * A runner connection closed: its requests fail, and its streams are gone.
   * The viewers stay: a stream starts again when the runner is back.
   *
   * @param link - The connection.
   */
  private onRunnerClosed(link: RunnerLink): void {
    for (const watch of this.watches.values()) {
      if (watch.link !== link) continue;
      watch.link = null;
      watch.streamId = null;
      watch.starting = null;
      watch.latest = null;
      // Its runner may already be connected to another server.
      void this.checkSession(watch.sessionId);
    }
    this.requests.get(link)?.close();
  }

  /**
   * Handles a message the gateway handed over.
   *
   * @param link - Connection it arrived on.
   * @param message - The message.
   */
  private onRunnerMessage(link: RunnerLink, message: RunnerMessage): void {
    if (message.type === 'browser.response') this.requests.get(link)?.receive(message);
  }

  /**
   * Checks a binary frame of a runner and relays it to the viewers of its
   * session.
   *
   * @remarks
   * Relayed only when its layout and metadata are valid, its session is
   * watched through this very connection (so it is a session of that
   * runner's sandbox), and its stream is the one this server started for
   * that session. Anything else is dropped: a sandbox cannot show its
   * pictures to the viewers of another session. A frame of the started
   * stream above its rate cap is dropped too, and not kept. A frame of a
   * stream still starting is kept, the latest one only, and charged to the
   * cap when {@link BrowserRelay.start} shows it.
   *
   * @param link - Connection the frame arrived on.
   * @param data - The frame's bytes.
   * @returns False when this server never started a stream on the
   *   connection: a binary frame is then a protocol error.
   */
  private onFrame(link: RunnerLink, data: Uint8Array): boolean {
    if (!this.streaming.has(link)) return false;
    let meta: BrowserFrameMeta;
    try {
      ({ meta } = decodeBrowserFrame(data));
    } catch {
      return this.dropped('unexpected');
    }
    const watch = this.watches.get(meta.sessionId);
    if (watch === undefined || watch.link !== link) return this.dropped('unexpected');
    if (meta.streamId === watch.starting) {
      // The runner's first picture overtook its answer (frames skip the
      // queue of its messages): kept, and shown right after `ready`. It is
      // charged to the rate cap then, when it is relayed: the runner chooses
      // when it answers.
      watch.latest = data;
      return true;
    }
    if (meta.streamId !== watch.streamId) return this.dropped('unexpected');
    // The runner limits its rate itself; this server does not rely on it.
    if (!watch.rate.admit(data.byteLength, performance.now())) return this.dropped('rate_limited');
    watch.latest = data;
    for (const viewer of watch.viewers) this.frame(viewer, data);
    return true;
  }

  /**
   * Starts a frame stream for a watched session, under a new stream id, and
   * tells its viewers once the runner accepted it.
   *
   * @param watch - The watched session.
   */
  private async start(watch: Watch): Promise<void> {
    const link = this.gateway.linkOf(watch.sandboxId);
    if (link === null || !link.has('browser')) {
      this.end(watch, link === null ? RUNNER_UNAVAILABLE : UNSUPPORTED);
      return;
    }
    const streamId = randomUUID();
    watch.link = link;
    watch.starting = streamId;
    watch.streamId = null;
    watch.latest = null;
    this.streaming.add(link);
    const result = await this.send(link, watch.sessionId, { op: 'screencast_start', streamId });
    if (this.watches.get(watch.sessionId) !== watch) return;
    // Replaced meanwhile: the runner went away, or came back on a new connection.
    if (watch.starting !== streamId) return;
    if (result.status === 'error') {
      // The runner may have started capturing before the reply timed out.
      if (result.error.code !== 'timeout') watch.starting = null;
      this.end(watch, result.error);
      return;
    }
    watch.starting = null;
    watch.streamId = streamId;
    // Set by `onFrame` while the runner answered: its first picture, if it
    // overtook the answer. Charged now, in the same burst as the frames that
    // follow it; one that does not fit is dropped like them.
    let first = latestFrame(watch);
    if (first !== null && !watch.rate.admit(first.byteLength, performance.now())) {
      this.dropped('rate_limited');
      first = null;
      watch.latest = null;
    }
    for (const viewer of watch.viewers) {
      this.text(viewer, { type: 'ready', sessionId: watch.sessionId, streamId });
      if (first !== null) this.frame(viewer, first);
    }
  }

  /**
   * Lets a stream start that nobody waits for. A failure is logged: an
   * unhandled rejection would end the server.
   *
   * @param task - The start.
   */
  private detached(task: Promise<void>): void {
    task.catch((error: unknown) => {
      this.logger.warn('could not start a browser stream', { error: String(error) });
    });
  }

  /**
   * Adds a viewer to a session, starting the stream for the first one.
   *
   * @param socket - The viewer's WebSocket, just accepted.
   * @param session - The session the viewer can access.
   * @param token - Login cookie the stream was opened with.
   * @param userId - Authorized viewer account.
   */
  private attach(socket: WebSocket, session: WatchedSession, token: string, userId: string): void {
    const viewer: Viewer = {
      socket,
      token,
      userId,
      alive: true,
      checkStartedAt: null,
      accessPaused: false,
    };
    socket.on('error', () => undefined);
    socket.on('pong', () => {
      viewer.alive = true;
    });
    // The client sends nothing; what it sends anyway is ignored.
    socket.on('message', () => undefined);
    const routed = this.route(session);
    if ('error' in routed) {
      this.refuse(viewer, routed.error);
      return;
    }
    let watch = this.watches.get(session.id);
    if (watch !== undefined && watch.viewers.size >= MAX_BROWSER_VIEWERS_PER_SESSION) {
      this.refuse(viewer, {
        code: 'too_many_viewers',
        message: `This browser already has ${MAX_BROWSER_VIEWERS_PER_SESSION} viewers`,
      });
      return;
    }
    if (watch === undefined) {
      watch = {
        sessionId: session.id,
        projectId: session.projectId,
        sandboxId: session.sandboxId,
        viewers: new Set(),
        link: null,
        streamId: null,
        starting: null,
        latest: null,
        rate: new FrameRateLimiter(this.config.browserRelay, performance.now()),
      };
      this.watches.set(session.id, watch);
    }
    const watched = watch;
    watched.viewers.add(viewer);
    socket.once('close', () => {
      this.detach(watched, viewer);
    });
    if (watched.streamId !== null) {
      this.text(viewer, { type: 'ready', sessionId: session.id, streamId: watched.streamId });
      if (watched.latest !== null) this.frame(viewer, watched.latest);
    } else if (watched.starting === null) {
      this.detached(this.start(watched));
    }
  }

  /**
   * Removes a viewer; when it was the last one of its session, stops the
   * stream and forgets the session and its last frame.
   *
   * @param watch - The watched session.
   * @param viewer - The viewer that left.
   */
  private detach(watch: Watch, viewer: Viewer): void {
    if (!watch.viewers.delete(viewer) || watch.viewers.size > 0) return;
    if (this.watches.get(watch.sessionId) !== watch) return;
    this.watches.delete(watch.sessionId);
    this.stop(watch);
  }

  /**
   * Tells the runner to stop the stream of a session nobody watches anymore.
   * This can also cancel a start whose answer has yet to arrive.
   * Cleanup does not wait for a reply or occupy a slot in the request pool.
   *
   * @param watch - The session, already removed from the watched ones.
   */
  private stop(watch: Watch): void {
    this.reportDropped(watch);
    const { link } = watch;
    const streamId = watch.streamId ?? watch.starting;
    watch.latest = null;
    watch.streamId = null;
    watch.starting = null;
    if (link === null || streamId === null) return;
    link.send({
      type: 'browser.request',
      requestId: randomUUID(),
      sessionId: watch.sessionId,
      request: { op: 'screencast_stop', streamId },
    });
  }

  /**
   * Logs how many frames of a stream its rate cap dropped since the last
   * line, if any: counts and ids only, never a frame or its metadata.
   *
   * @param watch - The watched session.
   */
  private reportDropped(watch: Watch): void {
    const dropped = watch.rate.takeDropped();
    if (dropped === null) return;
    this.logger.warn('browser frames dropped above the rate cap', {
      sessionId: watch.sessionId,
      sandboxId: watch.sandboxId,
      droppedFrames: dropped.frames,
      droppedBytes: dropped.bytes,
      maxFramesPerSecond: this.config.browserRelay.framesPerSecond,
      maxBytesPerSecond: this.config.browserRelay.bytesPerSecond,
    });
  }

  /**
   * Ends the stream of a session for all its viewers: an error message, then
   * their sockets close.
   *
   * @param watch - The watched session.
   * @param error - Why; `runner_unavailable`, `timeout` and `busy` are worth trying again.
   */
  private end(watch: Watch, error: BrowserError): void {
    if (this.watches.get(watch.sessionId) === watch) this.watches.delete(watch.sessionId);
    const viewers = [...watch.viewers];
    watch.viewers.clear();
    this.stop(watch);
    for (const viewer of viewers) this.refuse(viewer, error);
  }

  /**
   * Sends an error to a viewer and closes its socket.
   *
   * @param viewer - The viewer.
   * @param error - The error.
   */
  private refuse(viewer: Viewer, error: BrowserError): void {
    this.text(viewer, { type: 'error', code: error.code, message: error.message });
    viewer.socket.close(1000, error.code);
  }

  /**
   * Sends a text message to a viewer.
   *
   * @param viewer - The viewer.
   * @param message - The message.
   */
  private text(viewer: Viewer, message: BrowserViewerMessage): void {
    if (viewer.socket.readyState === viewer.socket.OPEN)
      viewer.socket.send(JSON.stringify(message));
  }

  /**
   * Writes a frame to a viewer whose socket has room, and skips it for one
   * that is slow: frames are never queued for a viewer.
   *
   * @param viewer - The viewer.
   * @param data - The frame, as the runner sent it.
   */
  private frame(viewer: Viewer, data: Uint8Array): void {
    const { socket } = viewer;
    if (viewer.accessPaused || socket.readyState !== socket.OPEN) return;
    // The stream's rate was capped in `onFrame`: only this socket's buffer decides.
    if (!canSendBrowserFrame(socket.bufferedAmount, Infinity)) {
      this.dropped('viewer_busy');
      return;
    }
    socket.send(data, { binary: true });
  }

  /**
   * Counts a frame that was not passed on (`orch_browser_relay_frames_dropped_total`).
   *
   * @param reason - Why: above the stream's rate cap, a viewer whose socket
   *   is full (counted per viewer), or a frame of no stream this server
   *   started on that connection.
   * @returns True, what `onFrame` answers for a binary frame it handled.
   */
  private dropped(reason: FrameDropReason): true {
    this.metrics.browserFramesDropped.inc({ reason });
    return true;
  }

  /**
   * Ends the stream of a session that ended or was deleted, or whose runner
   * is now connected to another server (its viewers reconnect there).
   *
   * @param sessionId - A watched session.
   */
  private async checkSession(sessionId: string): Promise<void> {
    try {
      const session = await this.sessions.detailById(sessionId);
      const watch = this.watches.get(sessionId);
      if (watch === undefined) return;
      if (session === null || isTerminalSessionStatus(session.status)) {
        this.end(watch, SESSION_CLOSED);
        return;
      }
      if (watch.link !== null) return;
      const elsewhere = await this.forwarding.target({}, watch.sandboxId);
      // Read again: a stream may have started here meanwhile.
      const current = this.watches.get(sessionId);
      if (elsewhere !== null && current === watch && current.link === null) {
        this.end(current, RUNNER_UNAVAILABLE);
      }
    } catch (error) {
      this.logger.warn('could not read a watched session', { sessionId, error: String(error) });
    }
  }

  /** Pings every viewer, and drops the ones that did not answer the previous ping. */
  private pingViewers(): void {
    for (const watch of this.watches.values()) {
      const activeViewer = [...watch.viewers].find(
        (viewer) => viewer.alive && !viewer.accessPaused,
      );
      if (watch.link !== null && activeViewer !== undefined) {
        void this.sandboxes
          .touchForAccess(watch.sandboxId, watch.sessionId, activeViewer.userId, 2 * VIEWER_PING_MS)
          .catch((error: unknown) => {
            this.logger.warn('could not renew browser activity', {
              sessionId: watch.sessionId,
              error: String(error),
            });
          });
      }
      for (const viewer of watch.viewers) {
        if (!viewer.alive) {
          viewer.socket.terminate();
          continue;
        }
        viewer.alive = false;
        viewer.socket.ping();
      }
    }
  }

  /**
   * Rechecks the login session of every viewer, as the session stream does:
   * a stream closes within about two seconds of a logout, a revocation or
   * an expiry, and when a check fails or stalls.
   */
  private checkLogins(): void {
    for (const watch of this.watches.values()) {
      for (const viewer of watch.viewers) {
        if (viewer.checkStartedAt !== null) {
          if (performance.now() - viewer.checkStartedAt >= AUTH_POLL_MS) {
            viewer.socket.close(1008, 'login check stalled');
          }
          continue;
        }
        this.checkViewer(watch, viewer, true);
      }
    }
  }

  private checkViewer(watch: Watch, viewer: Viewer, idle = false): void {
    viewer.checkStartedAt = performance.now();
    viewer.checkAgain = false;
    const authorize = async (): Promise<boolean> => {
      const user = await this.auth.userForToken(viewer.token);
      if (user === null) return false;
      await this.organizations.checkSession(
        user,
        watch.sessionId,
        routeAction('/api/sessions/:id/browser/stream'),
      );
      return true;
    };
    void (
      idle
        ? idleAuthorization(this.auth, viewer.token, `viewer:${watch.sessionId}`, authorize)
        : authorize()
    )
      .catch(() => false)
      .then((valid) => {
        if (!valid) viewer.socket.close(1008, 'login session ended');
        else if (viewer.checkAgain && watch.viewers.has(viewer)) this.checkViewer(watch, viewer);
        else {
          viewer.checkStartedAt = null;
          viewer.accessPaused = false;
        }
      });
  }

  /**
   * Takes the upgrade of a viewer stream.
   *
   * @param request - The upgrade request.
   * @param socket - The raw socket.
   * @param head - First bytes of the upgraded stream.
   * @returns False for a path that is not a viewer stream's.
   */
  private upgrade(request: IncomingMessage, socket: Duplex, head: Buffer): boolean {
    if (!isViewerStreamPath(request.url)) return false;
    // Before any await: until `ws` takes over nobody else listens for errors
    // on the raw socket, and a client that resets the connection would
    // otherwise be an uncaught exception that kills the process.
    const onError = (): void => {
      socket.destroy();
    };
    socket.on('error', onError);
    this.accept(request, socket, head, onError).catch((error: unknown) => {
      this.logger.warn('viewer upgrade failed', {
        error: error instanceof Error ? error.message : 'unknown error',
      });
      socket.destroy();
    });
    return true;
  }

  /**
   * Authenticates a viewer and accepts its WebSocket: its own origin, a
   * valid login cookie, and a session the user owns.
   *
   * @param request - The upgrade request.
   * @param socket - The raw socket.
   * @param head - First bytes of the upgraded stream.
   * @param onError - The error listener added by {@link BrowserRelay.upgrade}.
   */
  private async accept(
    request: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    onError: () => void,
  ): Promise<void> {
    const reject = (status: number, text: string): void => {
      socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    };
    const sessionId = viewerStreamSession(request.url);
    if (sessionId === null) {
      reject(404, 'Not Found');
      return;
    }
    const encrypted = (request.socket as Partial<TLSSocket>).encrypted === true;
    if (!isOwnOrigin(request.headers, encrypted, this.config.publicOrigin)) {
      reject(403, 'Forbidden');
      return;
    }
    const token = cookieValue(request.headers.cookie, SESSION_COOKIE);
    const user = token === null ? null : await this.auth.userForToken(token);
    if (token === null || user === null) {
      reject(401, 'Unauthorized');
      return;
    }
    let session: SessionDetail;
    try {
      await this.organizations.checkSession(
        user,
        sessionId,
        routeAction('/api/sessions/:id/browser/stream'),
      );
      session = await this.sessions.get(user, sessionId);
    } catch (error) {
      if (!(error instanceof HttpException)) throw error;
      if (error.getStatus() === 403) reject(403, 'Forbidden');
      else if (error.getStatus() === 404) reject(404, 'Not Found');
      else throw error;
      return;
    }
    if (!isTerminalSessionStatus(session.status) && session.sandbox?.status !== 'wake_failed') {
      await this.sandboxes.touchForAccess(
        session.sandboxId,
        session.id,
        user.id,
        2 * VIEWER_PING_MS,
      );
    }
    // The runner may be connected to another server: that server takes the
    // viewer, and checks it again. Unreachable, the viewer is answered here.
    const target = isTerminalSessionStatus(session.status)
      ? null
      : await this.forwarding.target(request.headers, session.sandboxId);
    if (socket.destroyed) return;
    const here = async (): Promise<void> => {
      if ((await this.limits.admit(user.id, null, socket)) !== null) {
        reject(429, 'Too Many Requests');
        return;
      }
      if (socket.destroyed) return;
      this.wss.handleUpgrade(request, socket, head, (ws) => {
        socket.off('error', onError);
        this.attach(ws, session, token, user.id);
      });
    };
    if (target === null) {
      await here();
      return;
    }
    const close = proxyUpgrade(target, request, socket, head, this.forwarding.serverId, () => {
      void here().catch(() => socket.destroy());
    });
    this.forwarded.add(close);
    socket.once('close', () => {
      this.forwarded.delete(close);
    });
  }
}

/**
 * Reads the latest frame kept for a watched session.
 *
 * @param watch - The watched session.
 * @returns The frame, or null.
 */
function latestFrame(watch: Watch): Uint8Array | null {
  return watch.latest;
}
