import {
  nextSessionStatus,
  type EventPayload,
  type SessionEvent,
  type SessionStatus,
} from '@app/protocol';
import { normalizeEvents } from './event-log';

/** Fields shared by every timeline item. */
interface ItemBase {
  /** Stable React key. */
  key: string;
  /** Seq of the event that created the item. */
  seq: number;
  /** Timestamp of the event that created the item. */
  ts: string;
}

/** What a {@link NoteItem} reports, so the view can pick an icon. */
export type NoteKind = 'created' | 'cloning' | 'workspace' | 'ready' | 'detached' | 'history';

/** A short informational line (session created, workspace ready, …). */
export interface NoteItem extends ItemBase {
  kind: 'note';
  noteKind: NoteKind;
  text: string;
  /** Secondary text (path, commit, driver), or null. */
  detail: string | null;
}

/** A prompt the runner accepted. */
export interface UserMessageItem extends ItemBase {
  kind: 'user-message';
  text: string;
  commandId: string;
}

/** Assistant text or reasoning, concatenated from its deltas. */
export interface TextItem extends ItemBase {
  kind: 'assistant-message' | 'reasoning';
  turnId: string;
  messageId: string;
  text: string;
  /** True while more text may arrive: last item of the timeline, turn still running. */
  streaming: boolean;
}

/**
 * Status of a tool call card. `interrupted` means the turn or the session
 * ended before a result arrived.
 */
export type ToolCallStatus = 'running' | 'completed' | 'failed' | 'interrupted';

/** A tool call and, once it arrives, its result. */
export interface ToolCallItem extends ItemBase {
  kind: 'tool-call';
  turnId: string;
  toolCallId: string;
  name: string;
  title: string;
  toolKind: EventPayload<'tool.call'>['kind'];
  input: unknown;
  status: ToolCallStatus;
  /** Output text (possibly truncated), or null before the result. */
  output: string | null;
  truncated: boolean;
  blobKey: string | null;
  /** Seq of the `tool.result` event, or null before the result. */
  resultSeq: number | null;
}

/**
 * State of a permission card. `abandoned` means the turn or the session ended
 * without a `permission.resolved` event.
 */
export type PermissionState = 'pending' | 'resolved' | 'abandoned';

/** A permission request and its resolution. */
export interface PermissionItem extends ItemBase {
  kind: 'permission';
  turnId: string;
  requestId: string;
  toolCallId: string | null;
  title: string;
  description: string | null;
  options: EventPayload<'permission.requested'>['options'];
  state: PermissionState;
  resolution: Omit<EventPayload<'permission.resolved'>, 'turnId' | 'requestId'> | null;
}

/** End of a turn. */
export interface TurnEndItem extends ItemBase {
  kind: 'turn-end';
  turnId: string;
  /** Timestamp of the turn's `turn.started` event, or null when it is missing. */
  startedAt: string | null;
  stopReason: EventPayload<'turn.completed'>['stopReason'];
  usage: EventPayload<'turn.completed'>['usage'];
}

/** An error reported by the agent or the runner. */
export interface ErrorItem extends ItemBase {
  kind: 'error';
  message: string;
  code: string | null;
  fatal: boolean;
}

/** The terminal event of the session. */
export interface TerminalItem extends ItemBase {
  kind: 'terminal';
  status: 'stopped' | 'crashed' | 'failed';
  reason: string;
  message: string | null;
  exitCode: number | null;
  oomKilled: boolean;
}

/** One entry of the session timeline, in event order. */
export type TimelineItem =
  | NoteItem
  | UserMessageItem
  | TextItem
  | ToolCallItem
  | PermissionItem
  | TurnEndItem
  | ErrorItem
  | TerminalItem;

/** Result of {@link buildTimeline}. */
export interface Timeline {
  /** Items in the order their first event happened. */
  items: TimelineItem[];
  /** Session status recomputed from the events (see `nextSessionStatus`). */
  status: SessionStatus;
  /** Turn in progress, or null. */
  activeTurnId: string | null;
  /** Timestamp of the start of the turn in progress, or null. */
  activeTurnStartedAt: string | null;
  /** Terminal item, when the session ended. */
  terminal: TerminalItem | null;
  /** Highest seq folded, 0 for no events. */
  lastSeq: number;
}

/**
 * Mutable state of the fold. Indexes point into `items`.
 */
interface FoldState {
  items: TimelineItem[];
  texts: Map<string, number>;
  toolCalls: Map<string, number>;
  permissions: Map<string, number>;
  /** Timestamp of each turn's `turn.started` event. */
  turnStarts: Map<string, string>;
  activeTurnId: string | null;
  terminal: TerminalItem | null;
}

/**
 * Folds a session's events into display items.
 *
 * @remarks
 * Pure: the input may be unsorted and contain duplicates (it is normalized
 * first). Assistant and reasoning deltas are concatenated per
 * `(turnId, messageId)` at the position of their first chunk; tool results
 * and permission resolutions update the item of their call or request.
 *
 * @param input - Session events, in any order.
 * @returns The timeline.
 */
export function buildTimeline(input: readonly SessionEvent[]): Timeline {
  const events = normalizeEvents(input);
  const state: FoldState = {
    items: [],
    texts: new Map(),
    toolCalls: new Map(),
    permissions: new Map(),
    turnStarts: new Map(),
    activeTurnId: null,
    terminal: null,
  };
  let status: SessionStatus = 'provisioning';
  for (const event of events) {
    status = nextSessionStatus(status, event.type);
    applyEvent(state, event);
  }
  finalize(state);
  return {
    items: state.items,
    status,
    activeTurnId: state.activeTurnId,
    activeTurnStartedAt:
      state.activeTurnId === null ? null : (state.turnStarts.get(state.activeTurnId) ?? null),
    terminal: state.terminal,
    lastSeq: events.at(-1)?.seq ?? 0,
  };
}

/**
 * Applies one event to the fold state.
 *
 * @param state - Fold state, mutated.
 * @param event - Next event in seq order.
 */
function applyEvent(state: FoldState, event: SessionEvent): void {
  const base = { key: `e${event.seq}`, seq: event.seq, ts: event.ts };
  const { items } = state;
  switch (event.type) {
    case 'session.created': {
      const { repoUrl, driver } = event.payload;
      items.push({
        ...base,
        kind: 'note',
        noteKind: 'created',
        text: `Session created (driver ${driver})`,
        detail: repoUrl,
      });
      return;
    }
    case 'session.ready': {
      const { workdir, runnerVersion } = event.payload;
      const detail = `${workdir} · runner ${runnerVersion}`;
      items.push({ ...base, kind: 'note', noteKind: 'ready', text: 'Agent ready', detail });
      return;
    }
    case 'workspace.cloning':
      items.push({
        ...base,
        kind: 'note',
        noteKind: 'cloning',
        text: 'Cloning repository…',
        detail: event.payload.repoUrl,
      });
      return;
    case 'workspace.ready': {
      const { path, commit } = event.payload;
      const detail = commit === null ? path : `${path} @ ${commit.slice(0, 7)}`;
      items.push({ ...base, kind: 'note', noteKind: 'workspace', text: 'Workspace ready', detail });
      return;
    }
    case 'user.message':
      items.push({ ...base, kind: 'user-message', ...event.payload });
      return;
    case 'turn.started':
      state.activeTurnId = event.payload.turnId;
      state.turnStarts.set(event.payload.turnId, event.ts);
      return;
    case 'assistant.delta':
    case 'reasoning.delta': {
      const kind = event.type === 'assistant.delta' ? 'assistant-message' : 'reasoning';
      const { turnId, messageId, text } = event.payload;
      const id = `${kind}:${turnId}:${messageId}`;
      const index = state.texts.get(id);
      const existing = index === undefined ? undefined : items[index];
      if (existing?.kind === 'assistant-message' || existing?.kind === 'reasoning') {
        existing.text += text;
        return;
      }
      state.texts.set(id, items.length);
      items.push({ ...base, kind, turnId, messageId, text, streaming: false });
      return;
    }
    case 'tool.call': {
      const { kind, ...call } = event.payload;
      state.toolCalls.set(`${call.turnId}:${call.toolCallId}`, items.length);
      items.push({
        ...base,
        ...call,
        kind: 'tool-call',
        toolKind: kind,
        status: 'running',
        output: null,
        truncated: false,
        blobKey: null,
        resultSeq: null,
      });
      return;
    }
    case 'tool.result': {
      const { turnId, toolCallId, status, output, truncated, blobKey } = event.payload;
      const index = state.toolCalls.get(`${turnId}:${toolCallId}`);
      const item = index === undefined ? undefined : items[index];
      if (item?.kind === 'tool-call')
        Object.assign(item, { status, output, truncated, blobKey, resultSeq: event.seq });
      return;
    }
    case 'permission.requested':
      state.permissions.set(event.payload.requestId, items.length);
      items.push({
        ...base,
        ...event.payload,
        kind: 'permission',
        state: 'pending',
        resolution: null,
      });
      return;
    case 'permission.resolved': {
      const { requestId, decision, optionId, source } = event.payload;
      const index = state.permissions.get(requestId);
      const item = index === undefined ? undefined : items[index];
      if (item?.kind === 'permission') {
        item.state = 'resolved';
        item.resolution = { decision, optionId, source };
      }
      return;
    }
    case 'turn.completed':
      if (state.activeTurnId === event.payload.turnId) state.activeTurnId = null;
      items.push({
        ...base,
        kind: 'turn-end',
        ...event.payload,
        startedAt: state.turnStarts.get(event.payload.turnId) ?? null,
      });
      return;
    case 'agent.error': {
      const { message, code, fatal } = event.payload;
      items.push({ ...base, kind: 'error', message, code, fatal });
      return;
    }
    case 'session.detached':
      items.push({
        ...base,
        kind: 'note',
        noteKind: 'detached',
        text: 'Runner detached',
        detail: event.payload.reason,
      });
      return;
    case 'session.stopped':
      pushTerminal(state, {
        ...base,
        kind: 'terminal',
        status: 'stopped',
        reason: event.payload.reason,
        message: null,
        exitCode: null,
        oomKilled: false,
      });
      return;
    case 'session.history_incomplete':
      items.push({
        ...base,
        kind: 'note',
        noteKind: 'history',
        text: 'History may be incomplete',
        detail: event.payload.message,
      });
      return;
    case 'session.crashed':
      pushTerminal(state, { ...base, kind: 'terminal', status: 'crashed', ...event.payload });
      return;
    case 'session.failed':
      pushTerminal(state, {
        ...base,
        kind: 'terminal',
        status: 'failed',
        exitCode: null,
        oomKilled: false,
        ...event.payload,
      });
      return;
  }
}

/**
 * Records the terminal event; only the first one counts (terminal is final).
 *
 * @param state - Fold state, mutated.
 * @param item - Terminal item.
 */
function pushTerminal(state: FoldState, item: TerminalItem): void {
  if (state.terminal !== null) return;
  state.terminal = item;
  state.activeTurnId = null;
  state.items.push(item);
}

/**
 * Computes the flags that depend on the whole history: whether the last text
 * is still streaming, which tool calls and permission requests were cut short.
 *
 * @param state - Fold state, mutated.
 */
function finalize(state: FoldState): void {
  const active = state.activeTurnId;
  for (const item of state.items) {
    if (item.kind === 'tool-call' && item.status === 'running' && item.turnId !== active) {
      item.status = 'interrupted';
    } else if (item.kind === 'permission' && item.state === 'pending' && item.turnId !== active) {
      item.state = 'abandoned';
    }
  }
  const last = state.items.at(-1);
  if (
    (last?.kind === 'assistant-message' || last?.kind === 'reasoning') &&
    last.turnId === active
  ) {
    last.streaming = true;
  }
}
