import { constants, createReadStream } from 'node:fs';
import { mkdir, open, readdir, readFile, rename, rm } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import {
  AgentDriverIdSchema,
  AgentExecutionModeSchema,
  AgentInstructionsMarkdownSchema,
  AgentEffortSchema,
  AgentOptionsSchema,
  ApprovalModeSchema,
  AttachmentListSchema,
  EventPayloadSchemas,
  GitBranchNameSchema,
  GitRefNameSchema,
  GitShaSchema,
  ModelIdSchema,
  OrchestratorRestartContextSchema,
  IdSchema,
  parseSessionEvent,
  PromptSourceSchema,
  type EventBody,
  type EventPayload,
  type RecoveryBranchState,
  type SessionEvent,
  SessionRoleSchema,
  RunnerRepositorySnapshotSchema,
  RunnerScriptsSchema,
} from '@app/protocol';
import { z } from 'zod';
import { createLogger, errorMessage, type Logger } from '../log.js';
import {
  ScriptRecoverySchema,
  summarizeScriptEvent,
  type ScriptRecovery,
} from '../scripts/script-recovery.js';

const LOG_READ_BYTES = 64 * 1024;
const MAX_SENT_REPLAY_CHECKPOINTS = 64;
const NEWLINE = 0x0a;

function missingBuffer(error: unknown): never {
  if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
    throw new LostSessionBufferError('A session buffer file is missing');
  }
  throw error;
}

const MAX_RECOVERY_COMMAND_IDS = 1000;

/** Name of the event buffer in a session directory. */
export const EVENTS_FILE = 'events.jsonl';

const COMPACTION_FILE = `${EVENTS_FILE}.tmp`;

/** Default per-session byte budget for {@link EVENTS_FILE}. */
export const DEFAULT_EVENT_LOG_MAX_BYTES = 256 * 1024 ** 2;

/** Name of the state file in a session directory. */
export const STATE_FILE = 'state.json';

/** Schema of `state.json`. */
export const SessionStateSchema = z.object({
  version: z.literal(1),
  sessionId: IdSchema,
  /** First seq assigned to this buffer at attach, absent in older buffers. */
  firstSeq: z.int().min(1).optional(),
  /** Next seq to assign. Can lag behind `events.jsonl`; see {@link SessionStore.load}. */
  nextSeq: z.int().min(1),
  /** Highest seq the server acknowledged as stored. */
  ackedSeq: z.int().min(0),
  session: z.object({
    name: z.string(),
    driver: AgentDriverIdSchema,
    agentExecutionMode: AgentExecutionModeSchema.optional(),
    repoUrl: z.string().nullable(),
    repositories: RunnerRepositorySnapshotSchema.optional(),
    /** Agent working directory, once the workspace is prepared. */
    workdir: z.string().nullable(),
    sharedWorkspace: z.literal(true).optional(),
    /** Setup finished in this workspace before a previous buffer was lost. */
    recoveredWorkspace: z.literal(true).optional(),
    model: ModelIdSchema.nullable().optional(),
    effort: AgentEffortSchema.nullable().optional(),
    approvalMode: ApprovalModeSchema.optional(),
    /** Agent options that are on; absent in older buffers: none. */
    agentOptions: AgentOptionsSchema.optional(),
    role: SessionRoleSchema.optional(),
    agentInstructions: AgentInstructionsMarkdownSchema.optional(),
    /** The project's "Agent merges" when not `off` (`session.attach`). */
    agentMerges: z.enum(['ask', 'auto']).optional(),
    conversationContext: OrchestratorRestartContextSchema.optional(),
    scripts: RunnerScriptsSchema.optional(),
    /** The session's branch (`session.attach`), checked out once the workspace is ready. */
    branch: GitBranchNameSchema.optional(),
    /** Branch to start `branch` from; absent: the cloned one. */
    baseBranch: GitRefNameSchema.optional(),
    requireBranch: z.literal(true).optional(),
  }),
  /** True once the attach procedure (workspace and driver start) finished, successfully or not. */
  attached: z.boolean(),
  /** Native conversation id written before the first turn. */
  driverConversationId: z.string().min(1).optional(),
  /** Request whose agent and queued prompts are fenced on restart. */
  handoffPauseId: IdSchema.optional(),
  /** Set by a `session.detach` command; the session accepts no more prompts. */
  detached: z.object({ reason: z.string() }).nullable(),
  /** Durable command receipts retained until the server confirms settlement. */
  processedCommandIds: z.array(z.string()),
  /** Accepted prompts whose turn has not started yet, in order. */
  queuedPrompts: z.array(
    z.object({
      commandId: IdSchema,
      text: z.string(),
      authorId: IdSchema.optional(),
      attachments: AttachmentListSchema.optional(),
      /** Where the prompt comes from when the user did not type it. */
      source: PromptSourceSchema.optional(),
    }),
  ),
  /**
   * A command persisted with its state change before appending its event
   * (composer settings, a queue change, a pull request linked or failed),
   * so a restart in between writes the event once.
   */
  pendingComposerEvent: z
    .discriminatedUnion('type', [
      z.object({
        type: z.literal('session.transferred'),
        payload: EventPayloadSchemas['session.transferred'],
      }),
      z.object({
        type: z.literal('session.handoff'),
        payload: EventPayloadSchemas['session.handoff'],
      }),
      z.object({
        type: z.literal('session.configured'),
        payload: EventPayloadSchemas['session.configured'],
      }),
      z.object({
        type: z.literal('prompt.cancelled'),
        payload: EventPayloadSchemas['prompt.cancelled'],
      }),
      z.object({
        type: z.literal('prompt.edited'),
        payload: EventPayloadSchemas['prompt.edited'],
      }),
      z.object({
        type: z.literal('prompts.reordered'),
        payload: EventPayloadSchemas['prompts.reordered'],
      }),
      z.object({
        type: z.literal('pull_request.linked'),
        payload: EventPayloadSchemas['pull_request.linked'],
      }),
      z.object({
        type: z.literal('pull_request.failed'),
        payload: EventPayloadSchemas['pull_request.failed'],
      }),
    ])
    .optional(),
  /**
   * Remote head of the session's branch when the runner took the branch from
   * the remote at attach: push detection's baseline until the first
   * `branch.pushed`, so that head is not reported as a push of this session.
   */
  pushBaseline: GitShaSchema.optional(),
  /** Recovery state for the acknowledged prefix removed from the log. */
  checkpoint: z
    .object({
      throughSeq: z.int().min(0),
      openTurn: z.object({ turnId: z.string(), pendingRequestIds: z.array(z.string()) }).nullable(),
      startedTurnIds: z.array(z.string()),
      userMessageCommandIds: z.array(z.string()),
      cancelledPromptIds: z.array(z.string()).optional(),
      configuredCommandIds: z.array(z.string()).optional(),
      queueMutationCommandId: IdSchema.optional(),
      transferredCommandId: IdSchema.optional(),
      handoffCommandId: IdSchema.optional(),
      lastModelReport: EventPayloadSchemas['agent.models'].nullable().optional(),
      openTaskIds: z.array(z.string()).optional(),
      browserOpen: z.boolean().optional(),
      stoppedTaskCommandIds: z.array(IdSchema).optional(),
      lastUsage: EventPayloadSchemas['usage.updated'].nullable().optional(),
      detachedEmitted: z.boolean(),
      /** The `branch.created` event, once written. */
      branchCreated: EventPayloadSchemas['branch.created'].nullable().optional(),
      /** Head of the last `branch.pushed` event. */
      lastPushedHead: GitShaSchema.nullable().optional(),
      /** The pending pull request command's id, when its event is in the compacted prefix. */
      pullRequestCommandIds: z.array(z.string()).optional(),
      spawnedWorkerIds: z.array(IdSchema).optional(),
      scripts: ScriptRecoverySchema.optional(),
    })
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
 * Derives a turn id from a prompt command so the runner can recognise a turn on recovery.
 * @param commandId - Prompt command id.
 * @returns The turn id.
 */
export function turnIdFor(commandId: string): string {
  return `turn-${commandId}`;
}

/** The server's watermark predates the prefix already compacted on disk. */
export class CompactedHistoryError extends Error {}

/** A session buffer is missing files or cannot be replayed as a contiguous log. */
export class LostSessionBufferError extends Error {}

/**
 * What the event log says about unfinished work, computed when a store is
 * loaded after a runner restart.
 */
export interface LogSummary {
  /** Progress of Setup and scripts that were running when the log ended. */
  scripts: ScriptRecovery;
  /** Workers already recorded in the orchestrator's timeline. */
  spawnedWorkerIds: Set<string>;
  /** The turn that was started but not completed, with its unanswered permission requests. */
  openTurn: { turnId: string; pendingRequestIds: string[] } | null;
  /** Started turn ids still relevant to recovering queued prompts. */
  startedTurnIds: Set<string>;
  /** Emitted user message ids still relevant to recovering queued prompts. */
  userMessageCommandIds: Set<string>;
  /** Queued prompt ids already cancelled in the log. */
  cancelledPromptIds: Set<string>;
  /** Configure command ids already applied in the log. */
  configuredCommandIds: Set<string>;
  /** Edit and reorder command ids already applied in the log. */
  queueMutationCommandIds: Set<string>;
  /** Most recent driver model report, if any. */
  lastModelReport: EventPayload<'agent.models'> | null;
  /** Background tasks with a start and no end in the log. */
  openTaskIds: Set<string>;
  /** Whether the last browser lifecycle event left a browser open. */
  browserOpen: boolean;
  /** Stop commands whose terminal event was already written. */
  stoppedTaskCommandIds: Set<string>;
  /** Most recent account usage snapshot, if any. */
  lastUsage: EventPayload<'usage.updated'> | null;
  /** Whether a `session.detached` event was written. */
  detachedEmitted: boolean;
  /** The `branch.created` event, once written. */
  branchCreated: EventPayload<'branch.created'> | null;
  /** Head of the last `branch.pushed` event, or null before the first push. */
  lastPushedHead: string | null;
  /** Command ids of the `pull_request.linked` and `pull_request.failed` events. */
  pullRequestCommandIds: Set<string>;
  transferredCommandId: string | undefined;
  /** Most recent recorded handoff command, for crash recovery. */
  handoffCommandId: string | undefined;
  /**
   * Turns that have a `review.submitted`. Not in the compaction checkpoint:
   * a turn never outlives its process (a restart closes it).
   */
  reviewSubmittedTurnIds: Set<string>;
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
 * order. Replay reads durable events in pages from the log. When the file
 * reaches its budget, acknowledged events can be replaced by a recovery
 * checkpoint, leaving only the unacknowledged suffix on disk.
 */
export class SessionStore {
  /** Bytes removed by compaction since this store opened, keeping replay offsets stable. */
  private logStart = 0;
  /** Latest line boundary covered by a server acknowledgement. */
  private ackedReplayCheckpoint = { seq: 0, offset: 0 };
  /** A bounded set of later line boundaries, ordered by offset. */
  private readonly sentReplayCheckpoints: { seq: number; offset: number }[] = [];
  /** Ids in `state.processedCommandIds`, for O(1) lookup. */
  private processed: Set<string>;
  /** Receipt changes waiting to be included in the next state write. */
  private readonly receiptChanges = new Map<string, boolean>();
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
    /**
     * Startup recovery summary. Accepted prompt ids, the `branch.created`
     * event, the last pushed head and the turns with a submitted review are
     * also recorded on live appends.
     */
    readonly recovered: LogSummary,
    private events: FileHandle,
    /** Bytes of `events.jsonl` known to hold complete, durable lines. */
    private fileSize: number,
    private oldestSeq: number,
    /** Byte budget of `events.jsonl`: no event line larger than this can be appended. */
    readonly maxLogBytes: number,
    private readonly log: Logger,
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
    init: {
      sessionId: string;
      nextSeq: number;
      session: SessionMetadata;
      commandId: string;
      handoffPauseId?: string;
      recoveryBranch?: RecoveryBranchState;
      maxLogBytes?: number;
      log?: Logger;
    },
  ): Promise<SessionStore> {
    const dir = join(root, init.sessionId);
    await mkdir(dir, { recursive: true });
    const state: SessionState = {
      version: 1,
      sessionId: init.sessionId,
      firstSeq: init.nextSeq,
      nextSeq: init.nextSeq,
      ackedSeq: init.nextSeq - 1,
      session: init.session,
      attached: init.handoffPauseId !== undefined,
      ...(init.handoffPauseId === undefined ? {} : { handoffPauseId: init.handoffPauseId }),
      detached: null,
      processedCommandIds: [init.commandId],
      queuedPrompts: [],
    };
    if (init.recoveryBranch !== undefined) {
      const { headCommit, ...branchCreated } = init.recoveryBranch;
      state.checkpoint = {
        throughSeq: init.nextSeq - 1,
        openTurn: null,
        startedTurnIds: [],
        userMessageCommandIds: [],
        detachedEmitted: false,
        branchCreated,
        lastPushedHead: headCommit,
      };
      // Without a committed push, the base is the only known baseline.
      if (headCommit === null && branchCreated.baseCommit !== null) {
        state.pushBaseline = branchCreated.baseCommit;
      }
    }
    // Publish the state only after the new log exists. An attach with no
    // usable runtime replaces any remnants of the old buffer.
    await rm(join(dir, STATE_FILE), { force: true });
    const path = join(dir, EVENTS_FILE);
    await rm(path, { force: true });
    const events = await open(path, 'a+');
    try {
      await writeStateFile(dir, () => state);
    } catch (error) {
      await events.close();
      throw error;
    }
    return new SessionStore(
      dir,
      state,
      checkpointSummary(state.checkpoint),
      events,
      0,
      state.nextSeq,
      init.maxLogBytes ?? DEFAULT_EVENT_LOG_MAX_BYTES,
      init.log ?? createLogger('silent'),
    );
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
   * @param log - Logger for an incomplete final line.
   * @param maxLogBytes - Byte budget for the event file.
   * @returns The store.
   * @throws LostSessionBufferError when the state or event file is missing or damaged.
   */
  static async load(
    dir: string,
    log: Logger,
    maxLogBytes = DEFAULT_EVENT_LOG_MAX_BYTES,
  ): Promise<SessionStore> {
    const stateText = await readFile(join(dir, STATE_FILE), 'utf8').catch(missingBuffer);
    let state: SessionState;
    try {
      state = SessionStateSchema.parse(JSON.parse(stateText));
    } catch {
      throw new LostSessionBufferError('Invalid session state');
    }
    if (join(dir, '..', state.sessionId) !== dir) {
      throw new LostSessionBufferError('Session state does not match its directory');
    }
    // An interrupted compaction may leave the unpublished replacement behind.
    await rm(join(dir, COMPACTION_FILE), { force: true });
    const events = await open(join(dir, EVENTS_FILE), constants.O_RDWR | constants.O_APPEND).catch(
      missingBuffer,
    );
    let store: SessionStore | undefined;
    try {
      const { size } = await events.stat();
      const summary = checkpointSummary(state.checkpoint);
      const throughSeq = state.checkpoint?.throughSeq ?? 0;
      store = new SessionStore(dir, state, summary, events, size, state.nextSeq, maxLogBytes, log);
      let offset = 0;
      let lastSeq = Math.max(throughSeq, (state.firstSeq ?? 1) - 1);
      let oldestSeq: number | undefined;
      let previousSeq: number | undefined;
      while (offset < size) {
        const page = await store.readPage(offset, log);
        if (page.nextOffset === offset) {
          await events.truncate(offset);
          store.fileSize = offset;
          break;
        }
        offset = page.nextOffset;
        for (const event of page.events) {
          if (
            (previousSeq !== undefined && event.seq !== previousSeq + 1) ||
            (previousSeq === undefined &&
              (state.firstSeq !== undefined || throughSeq > 0) &&
              event.seq > lastSeq + 1)
          ) {
            throw new LostSessionBufferError('Gap in the event buffer');
          }
          oldestSeq ??= event.seq;
          previousSeq = event.seq;
          lastSeq = Math.max(lastSeq, event.seq);
          if (event.seq > throughSeq) summarizeEvent(summary, event);
        }
        if (lastSeq <= state.ackedSeq) store.rememberReplayOffset(lastSeq, offset);
      }
      if (state.firstSeq === undefined && oldestSeq === undefined && throughSeq === 0) {
        // A legacy buffer might be empty immediately after attach (seq 2).
        lastSeq = Math.min(state.ackedSeq, 1);
      }
      if (state.nextSeq > lastSeq + 1) {
        throw new LostSessionBufferError('The event buffer ends before its saved sequence');
      }
      state.nextSeq = lastSeq + 1;
      state.ackedSeq = Math.min(state.ackedSeq, lastSeq);
      store.oldestSeq = oldestSeq ?? state.nextSeq;
      if (store.fileSize > maxLogBytes) await store.compact();
      return store;
    } catch (error) {
      if (store === undefined) await events.close();
      else await store.close({ save: false });
      throw error;
    }
  }

  /**
   * Loads every session buffer under a root; directories that cannot be
   * loaded are logged and skipped.
   *
   * @param root - Sessions root, see {@link sessionsRoot}.
   * @param log - Logger.
   * @param maxLogBytes - Byte budget for each event file.
   * @returns The stores.
   */
  static async loadAll(
    root: string,
    log: Logger,
    maxLogBytes = DEFAULT_EVENT_LOG_MAX_BYTES,
  ): Promise<SessionStore[]> {
    await mkdir(root, { recursive: true });
    const stores: SessionStore[] = [];
    for (const entry of await readdir(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      try {
        stores.push(await SessionStore.load(join(root, entry.name), log, maxLogBytes));
      } catch (error) {
        if (!(error instanceof LostSessionBufferError)) {
          await Promise.all(stores.map((store) => store.close({ save: false })));
          throw error;
        }
        log.warn('Session buffer is missing or damaged', { dir: entry.name, error: error.message });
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

  /** Replay position immediately after the last durable line. */
  get logEnd(): number {
    return this.logStart + this.fileSize;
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
   * @throws Error when the budget is full, the store is closed, an earlier append failed, or the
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
      if (line.length <= this.maxLogBytes && this.fileSize + line.length > this.maxLogBytes) {
        await this.compact().catch((error: unknown) => {
          this.markFailed(error);
          throw error;
        });
      }
      if (this.fileSize + line.length > this.maxLogBytes) {
        throw new Error(`Event log byte limit (${String(this.maxLogBytes)}) exceeded`);
      }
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
      summarizeScriptEvent(this.recovered.scripts, event);
      if (event.type === 'user.message')
        this.recovered.userMessageCommandIds.add(event.payload.commandId);
      if (event.type === 'task.ended' && event.payload.commandId !== null)
        this.recovered.stoppedTaskCommandIds.add(event.payload.commandId);
      if (event.type === 'branch.created') this.recovered.branchCreated = event.payload;
      if (event.type === 'branch.pushed') this.recovered.lastPushedHead = event.payload.headCommit;
      if (event.type === 'review.submitted')
        this.recovered.reviewSubmittedTurnIds.add(event.payload.turnId);
      if (event.type === 'worker.spawned')
        this.recovered.spawnedWorkerIds.add(event.payload.workerSessionId);
      return event;
    });
  }

  private async compact(): Promise<boolean> {
    const throughSeq = this.state.ackedSeq;
    const previous = this.state.checkpoint?.throughSeq ?? 0;
    if (throughSeq < this.oldestSeq) return false;
    const summary = checkpointSummary(this.state.checkpoint);
    const path = join(this.dir, EVENTS_FILE);
    let oldestSeq: number | undefined;
    let keepFrom = this.fileSize;
    await scanEventFile(path, (event, offset) => {
      if (event.seq > throughSeq) {
        oldestSeq = event.seq;
        keepFrom = offset;
        return false;
      }
      if (event.seq > previous) summarizeEvent(summary, event);
      return true;
    });
    // Reclaim at least a quarter of the budget (or an oversized log) per copy.
    // A fully acknowledged file can be cleared immediately without copying a suffix.
    if (keepFrom < this.fileSize && keepFrom < Math.max(this.fileSize, this.maxLogBytes) / 4) {
      return false;
    }
    const tmp = join(this.dir, COMPACTION_FILE);
    const replacement = await open(tmp, 'w+');
    let size = 0;
    try {
      // Copy the suffix byte for byte so cursors held by an in-flight replay stay valid.
      if (keepFrom < this.fileSize) {
        for await (const data of createReadStream(path, {
          start: keepFrom,
          end: this.fileSize - 1,
        })) {
          const bytes = data as Buffer;
          const { bytesWritten } = await replacement.write(bytes);
          if (bytesWritten !== bytes.length)
            throw new Error('Short write compacting the event log');
          size += bytesWritten;
        }
        if (size !== this.fileSize - keepFrom)
          throw new Error('Unexpected end compacting the event log');
      }
      await replacement.datasync();
      const queued = this.state.queuedPrompts.map(({ commandId }) => commandId);
      const queuedIds = new Set(queued);
      const userMessages = [...summary.userMessageCommandIds];
      const pending = this.state.pendingComposerEvent;
      const cancelled = new Set(queued);
      if (pending?.type === 'prompt.cancelled') cancelled.add(pending.payload.commandId);
      this.state.checkpoint = {
        throughSeq,
        scripts: summary.scripts,
        ...(summary.spawnedWorkerIds.size === 0
          ? {}
          : { spawnedWorkerIds: [...summary.spawnedWorkerIds] }),
        openTurn: summary.openTurn,
        startedTurnIds: queued.map(turnIdFor).filter((id) => summary.startedTurnIds.has(id)),
        userMessageCommandIds: userMessages.filter(
          (id, index) =>
            queuedIds.has(id) || index >= userMessages.length - MAX_RECOVERY_COMMAND_IDS,
        ),
        cancelledPromptIds: [...cancelled].filter((id) => summary.cancelledPromptIds.has(id)),
        configuredCommandIds:
          pending?.type === 'session.configured' &&
          summary.configuredCommandIds.has(pending.payload.commandId)
            ? [pending.payload.commandId]
            : [],
        ...(pending?.type === 'session.transferred' &&
        pending.payload.commandId === summary.transferredCommandId
          ? { transferredCommandId: pending.payload.commandId }
          : {}),
        ...(pending?.type === 'session.handoff' &&
        pending.payload.commandId === summary.handoffCommandId
          ? { handoffCommandId: pending.payload.commandId }
          : {}),
        ...((pending?.type === 'prompt.edited' || pending?.type === 'prompts.reordered') &&
        summary.queueMutationCommandIds.has(pending.payload.commandId)
          ? { queueMutationCommandId: pending.payload.commandId }
          : {}),
        lastModelReport: summary.lastModelReport,
        openTaskIds: [...summary.openTaskIds],
        ...(summary.browserOpen ? { browserOpen: true } : {}),
        stoppedTaskCommandIds: [...summary.stoppedTaskCommandIds].slice(-MAX_RECOVERY_COMMAND_IDS),
        lastUsage: summary.lastUsage,
        detachedEmitted: summary.detachedEmitted,
        branchCreated: summary.branchCreated,
        lastPushedHead: summary.lastPushedHead,
        pullRequestCommandIds:
          (pending?.type === 'pull_request.linked' || pending?.type === 'pull_request.failed') &&
          summary.pullRequestCommandIds.has(pending.payload.commandId)
            ? [pending.payload.commandId]
            : [],
      };
      // Recovery ignores checkpointed lines if interrupted before the log rename.
      await this.persistState();
      const directory = await open(this.dir, 'r');
      try {
        await directory.sync();
        await rename(tmp, path);
        const old = this.events;
        this.events = replacement;
        this.logStart += keepFrom;
        this.fileSize = size;
        this.oldestSeq = oldestSeq ?? this.state.nextSeq;
        await old.close();
        await directory.sync();
      } finally {
        await directory.close();
      }
    } finally {
      if (this.events !== replacement) {
        await replacement.close();
        await rm(tmp, { force: true });
      }
    }
    return true;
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
    if (seq >= this.lastSeq) return this.logEnd;
    const acked = this.ackedReplayCheckpoint;
    const sent = this.sentReplayCheckpoints.findLast((checkpoint) => checkpoint.seq <= seq);
    return Math.max(this.logStart, acked.seq <= seq ? acked.offset : 0, sent?.offset ?? 0);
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
   * or a single larger line.
   *
   * @param offset - Byte offset at a line boundary.
   * @param log - Logger for an incomplete final line.
   * @returns Valid events in file order and the next line boundary, which stays
   *   at `offset` when there are no more complete lines.
   * @throws Error when the log cannot be read.
   */
  readPage(offset: number, log: Logger): Promise<{ events: SessionEvent[]; nextOffset: number }> {
    return this.enqueue(async () => {
      const position = Math.max(0, offset - this.logStart);
      const page = await readEventPage(this.events, position, this.fileSize, log);
      return { events: page.events, nextOffset: page.nextOffset + this.logStart };
    });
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
   * @throws Error when the store is closed, the state cannot be saved or the history was compacted.
   */
  rewindAck(seq: number): Promise<void> {
    return this.enqueue(() => {
      if (seq >= this.state.ackedSeq) return;
      const throughSeq = this.state.checkpoint?.throughSeq ?? 0;
      if (seq < throughSeq) {
        throw new CompactedHistoryError(
          `Event history through seq ${String(throughSeq)} was compacted`,
        );
      }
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
    return (
      this.processed.has(commandId) ||
      this.recovered.scripts.lastCueCommandId === commandId ||
      this.recovered.userMessageCommandIds.has(commandId) ||
      this.recovered.stoppedTaskCommandIds.has(commandId)
    );
  }

  /**
   * Records a command receipt with any other state mutation made before the
   * call. The receipt is visible to deduplication once the save succeeds.
   *
   * @param commandId - Command id.
   * @returns Resolves once `state.json` contains the id.
   * @throws Error when the state cannot be written.
   */
  recordCommand(commandId: string): Promise<void> {
    this.receiptChanges.set(commandId, true);
    return this.save();
  }

  /**
   * Drops receipts for commands the server durably settled.
   *
   * @param commandIds - Ids confirmed by the server.
   * @returns Resolves once the remaining receipts are durable.
   * @throws Error when the state cannot be written.
   */
  settleCommands(commandIds: readonly string[]): Promise<void> {
    let changed = false;
    for (const id of commandIds) {
      if (!this.processed.has(id)) continue;
      this.receiptChanges.set(id, false);
      changed = true;
    }
    return changed ? this.save() : Promise.resolve();
  }

  private async persistState(): Promise<void> {
    let committed: SessionState;
    try {
      committed = await writeStateFile(this.dir, () => {
        if (this.receiptChanges.size === 0) return this.state;
        const processed = new Set(this.processed);
        for (const [id, recorded] of this.receiptChanges) {
          if (recorded) processed.add(id);
          else processed.delete(id);
        }
        this.receiptChanges.clear();
        return { ...this.state, processedCommandIds: [...processed] };
      });
    } catch (error) {
      this.markFailed(error);
      throw error;
    }
    if (committed.processedCommandIds !== this.state.processedCommandIds) {
      this.state.processedCommandIds = committed.processedCommandIds;
      this.processed = new Set(committed.processedCommandIds);
    }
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
      if (this.fileSize > this.maxLogBytes && this.oldestSeq <= this.state.ackedSeq) {
        const compacted = await this.compact().catch((error: unknown) => {
          this.markFailed(error);
          throw error;
        });
        if (compacted) return;
      }
      await this.persistState();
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
 * @param snapshot - Captures the state and receipt changes together at serialization.
 * @returns The state that was written.
 */
async function writeStateFile(dir: string, snapshot: () => SessionState): Promise<SessionState> {
  const tmp = join(dir, `${STATE_FILE}.tmp`);
  const handle = await open(tmp, 'w');
  let state: SessionState;
  try {
    state = snapshot();
    await handle.writeFile(`${JSON.stringify(state, null, 2)}\n`);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(tmp, join(dir, STATE_FILE));
  const directory = await open(dir, 'r');
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
  return state;
}

/**
 * Reads a page using byte offsets so UTF-8 characters may cross read boundaries.
 *
 * @param file - The open event log.
 * @param offset - First byte to read, at a line boundary.
 * @param end - Exclusive limit of durable bytes.
 * @param log - Logger for an incomplete final line.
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
      return { events: parseEventLines(text), nextOffset: position + newline + 1 };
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
 * @returns Valid events in file order.
 * @throws LostSessionBufferError when a complete line is invalid.
 */
function parseEventLines(text: string): SessionEvent[] {
  const events: SessionEvent[] = [];
  for (const line of text.split('\n')) {
    if (line === '') continue;
    try {
      events.push(parseSessionEvent(JSON.parse(line)));
    } catch {
      throw new LostSessionBufferError('Invalid complete line in the event buffer');
    }
  }
  return events;
}

/**
 * Visits complete event lines in order until the visitor returns false.
 * @param path - Event file path.
 * @param visit - Receives each validated event and its byte offset in the file.
 */
async function scanEventFile(
  path: string,
  visit: (event: SessionEvent, offset: number) => boolean,
): Promise<void> {
  let completeBytes = 0;
  let parts: Buffer[] = [];
  for await (const data of createReadStream(path)) {
    const chunk = data as Buffer;
    let offset = 0;
    for (let newline = chunk.indexOf(10); newline !== -1; newline = chunk.indexOf(10, offset)) {
      const end = newline + 1;
      const tail = chunk.subarray(offset, end);
      const line = parts.length === 0 ? tail : Buffer.concat([...parts, tail]);
      parts = [];
      offset = end;
      completeBytes += line.length;
      if (line.length === 1) continue;
      let event: SessionEvent;
      try {
        event = parseSessionEvent(JSON.parse(line.toString('utf8')));
      } catch {
        throw new LostSessionBufferError('Invalid complete line in the event buffer');
      }
      if (!visit(event, completeBytes - line.length)) return;
    }
    if (offset < chunk.length) parts.push(chunk.subarray(offset));
  }
}

/**
 * Restores recovery metadata without mutating the on-disk checkpoint.
 * @param checkpoint - Stored summary, when any history was compacted.
 * @returns Mutable recovery metadata for scanning the remaining log.
 */
function checkpointSummary(checkpoint?: SessionState['checkpoint']): LogSummary {
  return {
    scripts: structuredClone(
      checkpoint?.scripts ?? { setup: [], open: [], setupErrorEmitted: false },
    ),
    spawnedWorkerIds: new Set(checkpoint?.spawnedWorkerIds),
    openTurn: structuredClone(checkpoint?.openTurn ?? null),
    startedTurnIds: new Set(checkpoint?.startedTurnIds),
    userMessageCommandIds: new Set(checkpoint?.userMessageCommandIds),
    cancelledPromptIds: new Set(checkpoint?.cancelledPromptIds),
    configuredCommandIds: new Set(checkpoint?.configuredCommandIds),
    queueMutationCommandIds: new Set(
      checkpoint?.queueMutationCommandId === undefined ? [] : [checkpoint.queueMutationCommandId],
    ),
    lastModelReport: checkpoint?.lastModelReport ?? null,
    openTaskIds: new Set(checkpoint?.openTaskIds),
    browserOpen: checkpoint?.browserOpen ?? false,
    stoppedTaskCommandIds: new Set(checkpoint?.stoppedTaskCommandIds),
    lastUsage: checkpoint?.lastUsage ?? null,
    detachedEmitted: checkpoint?.detachedEmitted ?? false,
    branchCreated: checkpoint?.branchCreated ?? null,
    lastPushedHead: checkpoint?.lastPushedHead ?? null,
    pullRequestCommandIds: new Set(checkpoint?.pullRequestCommandIds),
    transferredCommandId: checkpoint?.transferredCommandId,
    handoffCommandId: checkpoint?.handoffCommandId,
    reviewSubmittedTurnIds: new Set(),
  };
}

/**
 * Applies one event to the recovery summary.
 * @param summary - Summary to update.
 * @param event - The next event in sequence order.
 */
function summarizeEvent(summary: LogSummary, event: SessionEvent): void {
  summarizeScriptEvent(summary.scripts, event);
  switch (event.type) {
    case 'worker.spawned':
      summary.spawnedWorkerIds.add(event.payload.workerSessionId);
      break;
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
    case 'prompt.edited':
    case 'prompts.reordered':
      summary.queueMutationCommandIds.add(event.payload.commandId);
      break;
    case 'session.configured':
      summary.configuredCommandIds.add(event.payload.commandId);
      break;
    case 'agent.models':
      summary.lastModelReport = event.payload;
      break;
    case 'usage.updated':
      summary.lastUsage = event.payload;
      break;
    case 'task.started':
      summary.openTaskIds.add(event.payload.taskId);
      break;
    case 'task.ended':
      summary.openTaskIds.delete(event.payload.taskId);
      if (event.payload.commandId !== null)
        summary.stoppedTaskCommandIds.add(event.payload.commandId);
      break;
    case 'browser.opened':
      summary.browserOpen = true;
      break;
    case 'session.sleeping':
    case 'browser.closed':
      summary.browserOpen = false;
      break;
    case 'session.detached':
      summary.openTaskIds.clear();
      summary.browserOpen = false;
      summary.detachedEmitted = true;
      break;
    case 'branch.created':
      summary.branchCreated = event.payload;
      break;
    case 'branch.pushed':
      summary.lastPushedHead = event.payload.headCommit;
      break;
    case 'session.transferred':
      summary.transferredCommandId = event.payload.commandId;
      break;
    case 'session.handoff':
      summary.handoffCommandId = event.payload.commandId;
      break;
    case 'pull_request.linked':
    case 'pull_request.failed':
      summary.pullRequestCommandIds.add(event.payload.commandId);
      break;
    case 'review.submitted':
      summary.reviewSubmittedTurnIds.add(event.payload.turnId);
      break;
    default:
      break;
  }
}
