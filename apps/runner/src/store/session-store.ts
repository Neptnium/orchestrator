import { mkdir, open, readdir, readFile, rename, rm } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import {
  AgentDriverIdSchema,
  AgentEffortSchema,
  ApprovalModeSchema,
  AttachmentListSchema,
  EventPayloadSchemas,
  ModelIdSchema,
  IdSchema,
  parseSessionEvent,
  type EventBody,
  type EventPayload,
  type SessionEvent,
} from '@app/protocol';
import { z } from 'zod';
import { errorMessage, type Logger } from '../log.js';

const LOG_READ_BYTES = 64 * 1024;
const MAX_SENT_REPLAY_CHECKPOINTS = 64;
const NEWLINE = 0x0a;

/** How many processed command ids a session remembers, for idempotency. */
export const MAX_PROCESSED_COMMAND_IDS = 1000;

/** Name of the append-only event file in a session directory. */
export const EVENTS_FILE = 'events.jsonl';

/** Name of the state file in a session directory. */
export const STATE_FILE = 'state.json';

/** Schema of `state.json`. */
export const SessionStateSchema = z.object({
  version: z.literal(1),
  sessionId: IdSchema,
  /** Next seq to assign. Can lag behind `events.jsonl`; see {@link SessionStore.load}. */
  nextSeq: z.int().min(1),
  /** Highest seq the server acknowledged as stored. */
  ackedSeq: z.int().min(0),
  session: z.object({
    name: z.string(),
    driver: AgentDriverIdSchema,
    repoUrl: z.string().nullable(),
    /** Agent working directory, once the workspace is prepared. */
    workdir: z.string().nullable(),
    model: ModelIdSchema.nullable().optional(),
    effort: AgentEffortSchema.nullable().optional(),
    approvalMode: ApprovalModeSchema.optional(),
  }),
  /** True once the attach procedure (workspace and driver start) finished, successfully or not. */
  attached: z.boolean(),
  /** Set by a `session.detach` command; the session accepts no more prompts. */
  detached: z.object({ reason: z.string() }).nullable(),
  /** Ids of the commands already processed, oldest first, at most {@link MAX_PROCESSED_COMMAND_IDS}. */
  processedCommandIds: z.array(z.string()),
  /** Accepted prompts whose turn has not started yet, in order. */
  queuedPrompts: z.array(
    z.object({
      commandId: IdSchema,
      text: z.string(),
      attachments: AttachmentListSchema.optional(),
    }),
  ),
  /** A composer command persisted with its state change before appending its event. */
  pendingComposerEvent: z
    .discriminatedUnion('type', [
      z.object({
        type: z.literal('session.configured'),
        payload: EventPayloadSchemas['session.configured'],
      }),
      z.object({
        type: z.literal('prompt.cancelled'),
        payload: EventPayloadSchemas['prompt.cancelled'],
      }),
    ])
    .optional(),
});

/**
 * Persistent state of one session, as stored in `state.json`.
 *
 * @remarks
 * Mutate it through the owning {@link SessionStore} and call
 * {@link SessionStore.save} to persist; `nextSeq` and `ackedSeq` are managed
 * by the store itself.
 */
export type SessionState = z.infer<typeof SessionStateSchema>;

/** A prompt accepted by the runner whose turn has not started yet. */
export type QueuedPrompt = SessionState['queuedPrompts'][number];

/** Session metadata given by the `session.attach` command. */
export type SessionMetadata = SessionState['session'];

/**
 * What the event log says about unfinished work, computed when a store is
 * loaded after a runner restart.
 */
export interface LogSummary {
  /** The turn that was started but not completed, with its unanswered permission requests. */
  openTurn: { turnId: string; pendingRequestIds: string[] } | null;
  /** Every turn id that has a `turn.started` event. */
  startedTurnIds: Set<string>;
  /** Command ids of every `user.message` event. */
  userMessageCommandIds: Set<string>;
  /** Queued prompt ids already cancelled in the log. */
  cancelledPromptIds: Set<string>;
  /** Configure command ids already applied in the log. */
  configuredCommandIds: Set<string>;
  /** Most recent driver model report, if any. */
  lastModelReport: EventPayload<'agent.models'> | null;
  /** Whether a `session.detached` event was written. */
  detachedEmitted: boolean;
}

/**
 * Returns the directory holding every session buffer under a data directory.
 *
 * @param dataDir - Runner data directory (`ORCH_DATA_DIR`).
 * @returns `<dataDir>/runner/sessions`.
 */
export function sessionsRoot(dataDir: string): string {
  return join(dataDir, 'runner', 'sessions');
}

/**
 * The on-disk buffer of one session: `events.jsonl` and `state.json` in
 * `<dataDir>/runner/sessions/<sessionId>/`.
 *
 * @remarks
 * Every event is appended and flushed to `events.jsonl` before it is sent, so
 * nothing the server has not acknowledged can be lost by a runner or server
 * crash. `state.json` is replaced atomically (temporary file, fsync, rename).
 * Appends and state writes go through one queue, so they hit the disk in call
 * order. Replay reads durable events in pages from the log.
 */
export class SessionStore {
  /** Latest line boundary covered by a server acknowledgement. */
  private ackedReplayCheckpoint = { seq: 0, offset: 0 };
  /** A bounded set of later line boundaries, ordered by offset. */
  private readonly sentReplayCheckpoints: { seq: number; offset: number }[] = [];
  /** Ids in `state.processedCommandIds`, for O(1) lookup. */
  private readonly processed: Set<string>;
  /** Tail of the disk operation queue. */
  private queue: Promise<unknown> = Promise.resolve();
  /** Pending (not yet started) state write that new mutations can join. */
  private pendingSave: Promise<void> | null = null;
  private closed = false;
  /** Set when a failed append could not be undone: no more events may be written. */
  private broken: Error | null = null;

  private constructor(
    /** Session directory. */
    readonly dir: string,
    /** Persistent state; see {@link SessionState}. */
    readonly state: SessionState,
    /** Startup recovery summary, with accepted prompt ids also recorded on live appends. */
    readonly recovered: LogSummary,
    private readonly events: FileHandle,
    /** Bytes of `events.jsonl` known to hold complete, durable lines. */
    private fileSize: number,
  ) {
    this.processed = new Set(state.processedCommandIds);
  }

  /**
   * Creates the buffer of a newly attached session and persists its state.
   *
   * @param root - Sessions root, see {@link sessionsRoot}.
   * @param init - Session id, first seq, metadata and the attach command id.
   * @returns The store.
   * @throws Error when the directory or files cannot be written.
   */
  static async create(
    root: string,
    init: { sessionId: string; nextSeq: number; session: SessionMetadata; commandId: string },
  ): Promise<SessionStore> {
    const dir = join(root, init.sessionId);
    await mkdir(dir, { recursive: true });
    const state: SessionState = {
      version: 1,
      sessionId: init.sessionId,
      nextSeq: init.nextSeq,
      ackedSeq: init.nextSeq - 1,
      session: init.session,
      attached: false,
      detached: null,
      processedCommandIds: [init.commandId],
      queuedPrompts: [],
    };
    await writeStateFile(dir, state);
    const events = await open(join(dir, EVENTS_FILE), 'a+');
    const { size } = await events.stat();
    return new SessionStore(dir, state, emptySummary(), events, size);
  }

  /**
   * Loads a session buffer written by an earlier runner process.
   *
   * @remarks
   * A partial last line (crash during an append) is truncated away. `nextSeq`
   * is the maximum of the persisted value and the last seq in the log + 1,
   * because `state.json` is not rewritten on every append.
   *
   * @param dir - Session directory.
   * @param log - Logger for skipped lines.
   * @returns The store.
   * @throws Error when `state.json` is missing or invalid.
   */
  static async load(dir: string, log: Logger): Promise<SessionStore> {
    const state = SessionStateSchema.parse(
      JSON.parse(await readFile(join(dir, STATE_FILE), 'utf8')),
    );
    const events = await open(join(dir, EVENTS_FILE), 'a+');
    try {
      const { size } = await events.stat();
      const summary = emptySummary();
      const store = new SessionStore(dir, state, summary, events, size);
      let offset = 0;
      let lastSeq = 0;
      while (offset < size) {
        const page = await store.readPage(offset, log);
        if (page.nextOffset === offset) {
          await events.truncate(offset);
          store.fileSize = offset;
          break;
        }
        offset = page.nextOffset;
        for (const event of page.events) {
          lastSeq = Math.max(lastSeq, event.seq);
          summarize(summary, event);
        }
        if (lastSeq <= state.ackedSeq) store.rememberReplayOffset(lastSeq, offset);
      }
      state.nextSeq = Math.max(state.nextSeq, lastSeq + 1);
      state.ackedSeq = Math.min(state.ackedSeq, state.nextSeq - 1);
      return store;
    } catch (error) {
      await events.close();
      throw error;
    }
  }

  /**
   * Loads every session buffer under a root; directories that cannot be
   * loaded are logged and skipped.
   *
   * @param root - Sessions root, see {@link sessionsRoot}.
   * @param log - Logger.
   * @returns The stores.
   */
  static async loadAll(root: string, log: Logger): Promise<SessionStore[]> {
    await mkdir(root, { recursive: true });
    const stores: SessionStore[] = [];
    for (const entry of await readdir(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      try {
        stores.push(await SessionStore.load(join(root, entry.name), log));
      } catch (error) {
        log.error('Skipping unreadable session buffer', {
          dir: entry.name,
          error: errorMessage(error),
        });
      }
    }
    return stores;
  }

  /** Session id. */
  get sessionId(): string {
    return this.state.sessionId;
  }

  /** Highest seq assigned so far (0 before any). */
  get lastSeq(): number {
    return this.state.nextSeq - 1;
  }

  /** Byte offset immediately after the last durable line. */
  get logEnd(): number {
    return this.fileSize;
  }

  /**
   * Numbers an event, appends it to `events.jsonl` and flushes it to disk.
   *
   * @remarks
   * A failed, short or unflushed write leaves the file in an uncertain state:
   * some bytes of the line may be on disk. The file is truncated back to its
   * last known-good length and flushed, and the store then refuses every
   * later append, including those already queued: the failed event's seq is
   * never given to another event in this process. The session continues only
   * from a fresh {@link SessionStore.load}, which reads the repaired file (or,
   * if the repair failed too, drops a partial last line).
   *
   * @param body - Event type and payload.
   * @returns The numbered event, once it is on disk.
   * @throws Error when the store is closed, an earlier append failed, or the
   *   write fails (the seq is then not consumed and the file is repaired).
   */
  append(body: EventBody): Promise<SessionEvent> {
    return this.enqueue(async () => {
      if (this.broken !== null) throw this.broken;
      const event = {
        seq: this.state.nextSeq,
        type: body.type,
        payload: body.payload,
        ts: new Date().toISOString(),
      } as SessionEvent;
      const line = Buffer.from(`${JSON.stringify(event)}\n`, 'utf8');
      try {
        const { bytesWritten } = await this.events.write(line);
        if (bytesWritten !== line.length) {
          throw new Error(`short write: ${String(bytesWritten)} of ${String(line.length)} bytes`);
        }
        await this.events.datasync();
      } catch (error) {
        await this.repair(error);
        this.broken ??= new Error(
          `an earlier append failed (${errorMessage(error)}); reload the session to continue`,
        );
        throw error;
      }
      this.fileSize += line.length;
      this.state.nextSeq += 1;
      if (event.type === 'user.message')
        this.recovered.userMessageCommandIds.add(event.payload.commandId);
      return event;
    });
  }

  /**
   * Stops all writes (events and state) after a storage failure elsewhere,
   * for example a failed state save: memory may now disagree with what is on
   * disk, and only a fresh {@link SessionStore.load} continues the session.
   *
   * @param cause - The failure.
   */
  markFailed(cause: unknown): void {
    this.broken ??= new Error(
      `a write failed (${errorMessage(cause)}); reload the session to continue`,
    );
  }

  /** True once a write failed: the store accepts no more; see {@link SessionStore.append}. */
  get isBroken(): boolean {
    return this.broken !== null;
  }

  /**
   * Undoes an uncertain append: truncates `events.jsonl` to its last
   * known-good length and flushes. Records why when that fails too.
   *
   * @param cause - The error of the failed append.
   */
  private async repair(cause: unknown): Promise<void> {
    try {
      await this.events.truncate(this.fileSize);
      await this.events.datasync();
    } catch (error) {
      this.broken = new Error(
        `events.jsonl could not be repaired after a failed write (${errorMessage(cause)}; ` +
          `repair: ${errorMessage(error)}); no more events are written`,
      );
    }
  }

  /**
   * Finds a log position from which to replay events after a sequence number.
   *
   * @param seq - Highest seq already held by the server.
   * @returns A line boundary at or before the first event greater than `seq`.
   */
  replayOffset(seq: number): number {
    if (seq >= this.lastSeq) return this.fileSize;
    const acked = this.ackedReplayCheckpoint;
    const sent = this.sentReplayCheckpoints.findLast((checkpoint) => checkpoint.seq <= seq);
    return Math.max(acked.seq <= seq ? acked.offset : 0, sent?.offset ?? 0);
  }

  /**
   * Remembers a line boundary for the next replay, without changing the ack.
   *
   * @param seq - An upper bound on the seq of every event before the offset.
   * @param offset - Byte offset at a line boundary.
   */
  rememberReplayOffset(seq: number, offset: number): void {
    if (offset <= this.ackedReplayCheckpoint.offset) return;
    if (seq <= this.state.ackedSeq) {
      this.ackedReplayCheckpoint = { seq, offset };
      return;
    }
    if (offset <= (this.sentReplayCheckpoints.at(-1)?.offset ?? 0)) return;
    if (this.sentReplayCheckpoints.length === MAX_SENT_REPLAY_CHECKPOINTS) {
      // Keep the oldest boundary so a slow server can still establish a checkpoint.
      this.sentReplayCheckpoints.splice(1, 1);
    }
    this.sentReplayCheckpoints.push({ seq, offset });
  }

  /**
   * Reads the next page of the durable log, up to 64 KiB of complete lines
   * or a single larger line. Invalid lines are logged and skipped.
   *
   * @param offset - Byte offset at a line boundary.
   * @param log - Logger for invalid or partial lines.
   * @returns Valid events in file order and the next line boundary, which stays
   *   at `offset` when there are no more complete lines.
   * @throws Error when the log cannot be read.
   */
  readPage(offset: number, log: Logger): Promise<{ events: SessionEvent[]; nextOffset: number }> {
    return this.enqueue(() => readEventPage(this.events, offset, this.fileSize, log));
  }

  /**
   * Records a cumulative acknowledgement from the server.
   *
   * @param upToSeq - Every event up to this seq is stored by the server.
   * @returns True when it moved `ackedSeq` forward (the state is then saved in the background).
   */
  ack(upToSeq: number): boolean {
    const seq = Math.min(upToSeq, this.lastSeq);
    if (seq <= this.state.ackedSeq) return false;
    this.state.ackedSeq = seq;
    const covered = this.sentReplayCheckpoints.findLastIndex((checkpoint) => checkpoint.seq <= seq);
    if (covered >= 0) {
      const checkpoint = this.sentReplayCheckpoints.splice(0, covered + 1).at(-1);
      if (checkpoint !== undefined && checkpoint.offset > this.ackedReplayCheckpoint.offset) {
        this.ackedReplayCheckpoint = checkpoint;
      }
    }
    void this.save().catch(() => undefined);
    return true;
  }

  /**
   * Moves `ackedSeq` back when the server reports it stored less than it
   * acknowledged before (database restored from a backup). The runner can
   * then replay the missing events from the log.
   *
   * @param seq - Highest seq the server now holds.
   * @returns Resolves once the new acknowledgement is saved.
   * @throws Error when the store is closed or the state cannot be saved.
   */
  rewindAck(seq: number): Promise<void> {
    return this.enqueue(() => {
      if (seq >= this.state.ackedSeq) return;
      this.state.ackedSeq = seq;
      if (this.ackedReplayCheckpoint.seq > seq) {
        this.ackedReplayCheckpoint = { seq: 0, offset: 0 };
      }
      this.sentReplayCheckpoints.length = 0;
    }).then(() => this.save());
  }

  /**
   * Tells whether a command id was already processed.
   *
   * @param commandId - Command id.
   * @returns True when it was.
   */
  hasCommand(commandId: string): boolean {
    return this.processed.has(commandId) || this.recovered.userMessageCommandIds.has(commandId);
  }

  /**
   * Records a command id as processed (keeping the last
   * {@link MAX_PROCESSED_COMMAND_IDS}) and persists the state, together with
   * any other mutation made before the call.
   *
   * @param commandId - Command id.
   * @returns Resolves once `state.json` contains the id.
   * @throws Error when the state cannot be written.
   */
  recordCommand(commandId: string): Promise<void> {
    if (!this.processed.has(commandId)) {
      this.processed.add(commandId);
      const ids = this.state.processedCommandIds;
      ids.push(commandId);
      while (ids.length > MAX_PROCESSED_COMMAND_IDS) {
        const dropped = ids.shift();
        if (dropped !== undefined) this.processed.delete(dropped);
      }
    }
    return this.save();
  }

  /**
   * Persists the current state atomically. Calls made before a pending write
   * starts share that write.
   *
   * @returns Resolves once the state (as of the write) is on disk.
   * @throws Error when the store is closed or the write fails.
   */
  save(): Promise<void> {
    if (this.pendingSave) return this.pendingSave;
    const write = this.enqueue(async () => {
      this.pendingSave = null;
      if (this.broken !== null) throw this.broken;
      await writeStateFile(this.dir, this.state);
    });
    this.pendingSave = write;
    // A write that never started (store closed) must not be joined forever.
    write.catch(() => {
      if (this.pendingSave === write) this.pendingSave = null;
    });
    return write;
  }

  /**
   * Waits for queued disk operations, writes the state a last time (unless
   * `save` is false) and closes the event file. Further operations fail.
   *
   * @param options - With `save: false` the state file stays as last saved
   *   (after a storage failure, memory may disagree with the event log).
   * @returns Resolves once closed.
   */
  async close(options: { save?: boolean } = {}): Promise<void> {
    if (this.closed) return;
    if (options.save ?? true) await this.save().catch(() => undefined);
    this.closed = true;
    await this.queue.catch(() => undefined);
    await this.events.close();
  }

  /**
   * Closes the store and deletes the session directory (session closed by
   * the server: its events will never be accepted again).
   *
   * @returns Resolves once deleted.
   */
  async destroy(): Promise<void> {
    this.closed = true;
    await this.queue.catch(() => undefined);
    await this.events.close().catch(() => undefined);
    await rm(this.dir, { recursive: true, force: true });
  }

  /**
   * Runs a disk operation after every earlier one.
   *
   * @param task - The operation.
   * @returns Its result.
   */
  private enqueue<T>(task: () => T | Promise<T>): Promise<T> {
    const run = this.queue.then(() => {
      if (this.closed) throw new Error(`Session store ${this.sessionId} is closed`);
      return task();
    });
    this.queue = run.catch(() => undefined);
    return run;
  }
}

/**
 * Writes `state.json` atomically: temporary file, fsync, rename.
 *
 * @param dir - Session directory.
 * @param state - State to write.
 */
async function writeStateFile(dir: string, state: SessionState): Promise<void> {
  const tmp = join(dir, `${STATE_FILE}.tmp`);
  const handle = await open(tmp, 'w');
  try {
    await handle.writeFile(`${JSON.stringify(state, null, 2)}\n`);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(tmp, join(dir, STATE_FILE));
}

/**
 * Reads a page using byte offsets so UTF-8 characters may cross read boundaries.
 *
 * @param file - The open event log.
 * @param offset - First byte to read, at a line boundary.
 * @param end - Exclusive limit of durable bytes.
 * @param log - Logger for invalid lines.
 * @returns The events in the complete lines and the position after them.
 */
async function readEventPage(
  file: FileHandle,
  offset: number,
  end: number,
  log: Logger,
): Promise<{ events: SessionEvent[]; nextOffset: number }> {
  const parts: Buffer[] = [];
  let position = offset;
  while (position < end) {
    const size = Math.min(LOG_READ_BYTES, end - position);
    const buffer = Buffer.allocUnsafe(size);
    const { bytesRead } = await file.read(buffer, 0, size, position);
    if (bytesRead === 0) throw new Error('Unexpected end of the event buffer');
    const bytes = buffer.subarray(0, bytesRead);
    // Take all complete lines from the first read. When following a large
    // line, stop at its newline so the page contains just that event.
    const newline = parts.length === 0 ? bytes.lastIndexOf(NEWLINE) : bytes.indexOf(NEWLINE);
    if (newline !== -1) {
      parts.push(bytes.subarray(0, newline + 1));
      const text = Buffer.concat(parts).toString('utf8');
      return { events: parseEventLines(text, log), nextOffset: position + newline + 1 };
    }
    parts.push(bytes);
    position += bytesRead;
  }
  if (parts.length > 0) log.warn('Dropping a partial last line of the event buffer');
  return { events: [], nextOffset: offset };
}

/**
 * Parses complete lines of the event log.
 *
 * @param text - Complete JSON lines.
 * @param log - Logger for invalid lines.
 * @returns Valid events in file order.
 */
function parseEventLines(text: string, log: Logger): SessionEvent[] {
  const events: SessionEvent[] = [];
  for (const line of text.split('\n')) {
    if (line === '') continue;
    try {
      events.push(parseSessionEvent(JSON.parse(line)));
    } catch (error) {
      log.error('Skipping an invalid line of the event buffer', {
        error: errorMessage(error),
      });
    }
  }
  return events;
}

/**
 * Returns a summary with nothing unfinished.
 *
 * @returns An empty {@link LogSummary}.
 */
function emptySummary(): LogSummary {
  return {
    openTurn: null,
    startedTurnIds: new Set(),
    userMessageCommandIds: new Set(),
    cancelledPromptIds: new Set(),
    configuredCommandIds: new Set(),
    lastModelReport: null,
    detachedEmitted: false,
  };
}

/**
 * Updates what a session log leaves unfinished.
 *
 * @param summary - Summary through the previous event.
 * @param event - Next event, in log order.
 */
function summarize(summary: LogSummary, event: SessionEvent): void {
  switch (event.type) {
    case 'turn.started':
      summary.openTurn = { turnId: event.payload.turnId, pendingRequestIds: [] };
      summary.startedTurnIds.add(event.payload.turnId);
      break;
    case 'turn.completed':
      if (summary.openTurn?.turnId === event.payload.turnId) summary.openTurn = null;
      break;
    case 'permission.requested':
      summary.openTurn?.pendingRequestIds.push(event.payload.requestId);
      break;
    case 'permission.resolved':
      if (summary.openTurn) {
        summary.openTurn.pendingRequestIds = summary.openTurn.pendingRequestIds.filter(
          (id) => id !== event.payload.requestId,
        );
      }
      break;
    case 'user.message':
      summary.userMessageCommandIds.add(event.payload.commandId);
      break;
    case 'prompt.cancelled':
      summary.cancelledPromptIds.add(event.payload.commandId);
      break;
    case 'session.configured':
      summary.configuredCommandIds.add(event.payload.commandId);
      break;
    case 'agent.models':
      summary.lastModelReport = event.payload;
      break;
    case 'session.detached':
      summary.detachedEmitted = true;
      break;
    default:
      break;
  }
}
