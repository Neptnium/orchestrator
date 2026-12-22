import type { EventPayload } from '@app/protocol';
import {
  nextSessionStatus,
  trackSessionPermissions,
  type RunningTaskView,
  type SessionEvent,
  type SessionStatus,
} from '@app/protocol';
import { normalizeEvents } from '../../../lib/event-log';
import type {
  ErrorItem,
  FilesChangedItem,
  PermissionItem,
  PlanItem,
  TerminalItem,
  TextItem,
  Timeline,
  TimelineItem,
  ToolCallItem,
  ToolGroupItem,
  TurnItem,
  UserMessageItem,
} from './items';

/*
 * The fold from session events to timeline items (docs/protocol.md, "Rich
 * timeline"). It is incremental: `foldTimeline` applies only the events
 * appended since the previous result, and replaces (never mutates) the items
 * it changes, so the chat redraws only those. Any other change of the input
 * (an older event inserted, a first rich event) folds everything again.
 */

/** Event types that only a runner reporting rich-timeline data writes. */
const RICH_EVENT_TYPES: ReadonlySet<SessionEvent['type']> = new Set([
  'tool.updated',
  'plan.updated',
  'task.started',
  'task.updated',
  'task.ended',
  'files.changed',
]);

/**
 * Tells whether an event carries rich-timeline data: a type logs written
 * before the rich timeline never contain, or a tool call or result with one
 * of the fields added for it (command, description, paths, exit code, files).
 *
 * @param event - Any session event.
 * @returns True for rich-timeline data.
 */
export function isRichEvent(event: SessionEvent): boolean {
  if (RICH_EVENT_TYPES.has(event.type)) return true;
  if (event.type === 'tool.call') {
    const { command, description, paths } = event.payload;
    return command !== undefined || description !== undefined || paths !== undefined;
  }
  if (event.type === 'tool.result') {
    return event.payload.exitCode !== undefined || event.payload.files !== undefined;
  }
  return false;
}

/** Where a tool call lives: its row, and its index in a group (-1 for a lone `tool-call` row). */
interface CallPosition {
  row: number;
  call: number;
}

/** Removes `readonly` from the fields of a type, for the fold's own copies. */
type Mutable<T> = { -readonly [K in keyof T]: T[K] };

/** Mutable state of the fold. Indexes point into `items`. */
interface FoldState {
  /** Whether rich-timeline data was seen (decided on the whole log, see {@link isRichEvent}). */
  rich: boolean;
  /** The items; copied by the first change of a step, so a published array never changes. */
  items: TimelineItem[];
  /** Accepted prompts awaiting a turn, in acceptance order. */
  prompts: Map<string, UserMessageItem & Pick<EventPayload<'user.message'>, 'attachments'>>;
  /** Whether `items` is the current step's own copy (see {@link writableItems}). */
  itemsOwned: boolean;
  /** Objects created by the current step: the only ones it may change in place. */
  fresh: WeakSet<object>;
  /** Text items by `kind:turnId:messageId`. */
  texts: Map<string, number>;
  /** Tool calls by `turnId:toolCallId`. */
  toolCalls: Map<string, CallPosition>;
  /** Permission requests by request id. */
  permissions: Map<string, number>;
  /** Plan cards by `[turnId, planId]`. */
  plans: Map<string, number>;
  /** Turn heads (rich timelines) by turn id. */
  turns: Map<string, number>;
  /** Timestamp of each turn's `turn.started` event. */
  turnStarts: Map<string, string>;
  /** Tool calls still running, by turn: marked interrupted when the turn stops being active. */
  openCalls: Map<string, Set<string>>;
  /** Permission requests still pending, by turn: marked abandoned when the turn stops being active. */
  openPermissions: Map<string, Set<string>>;
  /**
   * Indexes of the plan cards not ended yet, by turn (null: reported between
   * turns): ended when the turn stops being active, all of them when the
   * session ends.
   */
  openPlans: Map<string | null, Set<number>>;
  activeTurnId: string | null;
  terminal: TerminalItem | null;
  status: SessionStatus;
  pendingPermissionIds: Set<string>;
  lastSeq: number;
  /** Number of events folded. */
  count: number;
  /** Index of the item marked streaming, or -1. */
  streamingIndex: number;
  /** Running background tasks, in start order. */
  tasks: Map<string, RunningTaskView>;
  /** Published list of {@link FoldState.tasks}, kept while they do not change; null once they did. */
  tasksView: readonly RunningTaskView[] | null;
  /** Bumped by every step, so a stale result is detected (see {@link foldTimeline}). */
  version: number;
}

/**
 * Result of {@link foldTimeline}: the timeline, and (hidden) the state to
 * continue the fold from.
 */
export interface TimelineFold {
  /** The folded timeline. */
  readonly timeline: Timeline;
}

/** What {@link internals} keeps about a published fold. */
interface FoldInternals {
  /** The state it was published from (shared with the folds that continued it). */
  state: FoldState;
  /** Version of the state when it was published. */
  version: number;
  /** The result already folded from it, and for which input. */
  next?: { events: readonly SessionEvent[]; fold: TimelineFold };
}

/** State behind each published fold. */
const internals = new WeakMap<TimelineFold, FoldInternals>();

/**
 * Creates an empty fold state.
 *
 * @param rich - Whether the log carries rich-timeline data.
 * @returns The state.
 */
function emptyState(rich: boolean): FoldState {
  return {
    rich,
    items: [],
    prompts: new Map(),
    itemsOwned: false,
    fresh: new WeakSet(),
    texts: new Map(),
    toolCalls: new Map(),
    permissions: new Map(),
    plans: new Map(),
    turns: new Map(),
    turnStarts: new Map(),
    openCalls: new Map(),
    openPermissions: new Map(),
    openPlans: new Map(),
    activeTurnId: null,
    terminal: null,
    status: 'provisioning',
    pendingPermissionIds: new Set(),
    lastSeq: 0,
    count: 0,
    streamingIndex: -1,
    tasks: new Map(),
    tasksView: null,
    version: 0,
  };
}

/**
 * Folds a session's events into display items.
 *
 * @remarks
 * Pure: the input may be unsorted and contain duplicates (it is normalized
 * first). See {@link foldTimeline} for the rules.
 *
 * @param input - Session events, in any order.
 * @returns The timeline.
 */
export function buildTimeline(input: readonly SessionEvent[]): Timeline {
  return foldTimeline(null, input).timeline;
}

/**
 * Folds a session's events into display items, continuing from a previous
 * result when the events only grew at the end.
 *
 * @remarks
 * Assistant and reasoning deltas are concatenated per `(turnId, messageId)`
 * at the position of their first chunk; tool results, title updates and
 * permission resolutions update the item of their call or request.
 *
 * A log without rich-timeline data (see {@link isRichEvent}) gives one item
 * per tool call and a "Worked for" line after each turn, as before the rich
 * timeline. A rich log groups consecutive tool calls of a turn, puts a turn
 * head at each `turn.started`, a plan card per plan id and turn at its first
 * update, and the files a turn changed at its end. Both list the running
 * background tasks.
 *
 * Unchanged items keep their identity from one result to the next, and the
 * item array itself when no item changed. The
 * previous result is continued only if it is the latest one built from its
 * state and `events` starts with the events it folded; otherwise everything
 * is folded again, which gives the same timeline. Calling again with the
 * same `previous` and the same `events` array returns the same result (React
 * may render twice).
 *
 * @param previous - The previous result for the same session, or null.
 * @param events - The session's events, sorted by seq without duplicates
 *   (as `mergeEvents` keeps them); other input is normalized.
 * @returns The new result (`previous` itself when no event was added).
 */
export function foldTimeline(
  previous: TimelineFold | null,
  events: readonly SessionEvent[],
): TimelineFold {
  const inner = previous === null ? undefined : internals.get(previous);
  if (inner?.next?.events === events) return inner.next.fold;
  const fold = continueFold(previous, inner, events);
  if (inner !== undefined && fold !== previous) inner.next = { events, fold };
  return fold;
}

/**
 * Continues a fold with the appended events, or folds everything again.
 *
 * @param previous - The previous result, or null.
 * @param inner - Its internals, if any.
 * @param events - New input.
 * @returns The new result.
 */
function continueFold(
  previous: TimelineFold | null,
  inner: FoldInternals | undefined,
  events: readonly SessionEvent[],
): TimelineFold {
  if (previous !== null && inner !== undefined && inner.version === inner.state.version) {
    const { state } = inner;
    const tail = appendedTail(state, events);
    if (tail !== null) {
      if (tail.length === 0) return previous;
      if (state.rich || !tail.some(isRichEvent)) return publish(state, tail);
    }
  }
  const normalized = normalizeEvents(events);
  return publish(emptyState(normalized.some(isRichEvent)), normalized);
}

/**
 * Returns the events appended after those a state folded, if `events` only
 * grew at the end.
 *
 * @param state - Fold state.
 * @param events - New input.
 * @returns The appended events (possibly none), or null when the input
 *   changed otherwise.
 */
function appendedTail(
  state: FoldState,
  events: readonly SessionEvent[],
): readonly SessionEvent[] | null {
  if (events.length < state.count) return null;
  if (state.count > 0 && events[state.count - 1]?.seq !== state.lastSeq) return null;
  const tail = events.slice(state.count);
  let last = state.lastSeq;
  for (const event of tail) {
    if (event.seq <= last) return null;
    last = event.seq;
  }
  return tail;
}

/**
 * Applies events to a state and publishes the result.
 *
 * @param state - Fold state, mutated.
 * @param events - Events to apply, in seq order, after those already folded.
 * @returns The new result.
 */
function publish(state: FoldState, events: readonly SessionEvent[]): TimelineFold {
  state.itemsOwned = false;
  state.fresh = new WeakSet();
  for (const event of events) {
    trackSessionPermissions(state.pendingPermissionIds, event);
    state.status = nextSessionStatus(state.status, event.type, state.pendingPermissionIds.size > 0);
    applyEvent(state, event);
    state.lastSeq = event.seq;
  }
  state.count += events.length;
  markStreaming(state);
  state.tasksView ??= [...state.tasks.values()];
  state.version += 1;
  const { activeTurnId } = state;
  const fold: TimelineFold = {
    timeline: {
      items: state.items,
      status: state.status,
      activeTurnId,
      activeTurnStartedAt:
        activeTurnId === null ? null : (state.turnStarts.get(activeTurnId) ?? null),
      terminal: state.terminal,
      lastSeq: state.lastSeq,
      rich: state.rich,
      tasks: state.tasksView,
    },
  };
  internals.set(fold, { state, version: state.version });
  return fold;
}

/**
 * Returns the item array the current step may change: the published array
 * is copied on the step's first change, so a step that changes no item (a
 * task or usage event) publishes the same array, and the chat sees that
 * nothing it draws changed.
 *
 * @param state - Fold state.
 * @returns The step's own array.
 */
function writableItems(state: FoldState): TimelineItem[] {
  if (!state.itemsOwned) {
    state.items = state.items.slice();
    state.itemsOwned = true;
  }
  return state.items;
}

/**
 * Returns the item at an index as an object the current step may change,
 * replacing it with a copy if it was published before.
 *
 * @param state - Fold state.
 * @param index - Item index.
 * @returns The changeable item.
 */
function own<T extends TimelineItem>(state: FoldState, index: number): Mutable<T> {
  const item = state.items[index] as T;
  if (state.fresh.has(item)) return item;
  const copy = { ...item };
  state.fresh.add(copy);
  writableItems(state)[index] = copy;
  return copy;
}

/**
 * Appends an item.
 *
 * @param state - Fold state.
 * @param item - New item.
 * @returns Its index.
 */
function push(state: FoldState, item: TimelineItem): number {
  state.fresh.add(item);
  writableItems(state).push(item);
  return state.items.length - 1;
}

/**
 * Changes a tool call (copying it, and its group, if they were published).
 *
 * @param state - Fold state.
 * @param key - `turnId:toolCallId`.
 * @param patch - Fields to set.
 * @returns False when the call is unknown.
 */
function updateCall(state: FoldState, key: string, patch: Partial<ToolCallItem>): boolean {
  const position = state.toolCalls.get(key);
  if (position === undefined) return false;
  if (position.call < 0) {
    Object.assign(own<ToolCallItem>(state, position.row), patch);
    return true;
  }
  const group = own<ToolGroupItem>(state, position.row);
  let calls = group.calls as ToolCallItem[];
  if (!state.fresh.has(calls)) {
    calls = calls.slice();
    state.fresh.add(calls);
    group.calls = calls;
  }
  const call = calls[position.call];
  if (call === undefined) return false;
  if (state.fresh.has(call)) {
    Object.assign(call, patch);
  } else {
    const copy = { ...call, ...patch };
    state.fresh.add(copy);
    calls[position.call] = copy;
  }
  return true;
}

/**
 * Adds an id to a per-turn set.
 *
 * @param map - Sets by turn id.
 * @param turnId - Turn.
 * @param id - Id to add.
 */
function addOpen(map: Map<string, Set<string>>, turnId: string, id: string): void {
  let set = map.get(turnId);
  if (set === undefined) {
    set = new Set();
    map.set(turnId, set);
  }
  set.add(id);
}

/**
 * Ends the plan cards of a turn, or those reported between turns (see
 * {@link PlanItem.ended}).
 *
 * @param state - Fold state.
 * @param turnId - The turn, or null for the plans reported between turns.
 */
function endPlans(state: FoldState, turnId: string | null): void {
  for (const index of state.openPlans.get(turnId) ?? []) own<PlanItem>(state, index).ended = true;
  state.openPlans.delete(turnId);
}

/**
 * Changes the turn in progress. The tool calls still running and the
 * permission requests still pending in the turn that stops being active are
 * cut short: `interrupted` and `abandoned` (a later result or resolution
 * still applies). Its plans end: nothing updates them any more.
 *
 * @param state - Fold state.
 * @param next - New active turn, or null.
 */
function setActiveTurn(state: FoldState, next: string | null): void {
  const previous = state.activeTurnId;
  if (previous === next) return;
  state.activeTurnId = next;
  if (previous === null) return;
  for (const key of state.openCalls.get(previous) ?? []) {
    updateCall(state, key, { status: 'interrupted' });
  }
  state.openCalls.delete(previous);
  for (const requestId of state.openPermissions.get(previous) ?? []) {
    const index = state.permissions.get(requestId);
    if (index !== undefined) own<PermissionItem>(state, index).state = 'abandoned';
  }
  state.openPermissions.delete(previous);
  endPlans(state, previous);
}

/**
 * Marks the last item streaming when it is text of the running turn, and
 * no other item.
 *
 * @param state - Fold state.
 */
function markStreaming(state: FoldState): void {
  const lastIndex = state.items.length - 1;
  const last = state.items[lastIndex];
  const wanted =
    (last?.kind === 'assistant-message' || last?.kind === 'reasoning') &&
    last.turnId === state.activeTurnId
      ? lastIndex
      : -1;
  if (wanted === state.streamingIndex) return;
  const previous = state.items[state.streamingIndex];
  if (previous?.kind === 'assistant-message' || previous?.kind === 'reasoning') {
    own<TextItem>(state, state.streamingIndex).streaming = false;
  }
  if (wanted >= 0) own<TextItem>(state, wanted).streaming = true;
  state.streamingIndex = wanted;
}

/**
 * Records the terminal event of the current sandbox run.
 * The sandbox is gone, so no turn and no task runs any more, and no plan is
 * updated any more.
 *
 * @param state - Fold state.
 * @param item - Terminal item.
 */
function pushTerminal(state: FoldState, item: TerminalItem): void {
  if (state.terminal !== null) return;
  state.terminal = item;
  clearRuntime(state);
  push(state, item);
}

/**
 * Clears runtime state whose producer is gone.
 * @param state - Timeline state.
 */
function clearRuntime(state: FoldState): void {
  setActiveTurn(state, null);
  for (const turnId of [...state.openPlans.keys()]) endPlans(state, turnId);
  state.prompts.clear();
  clearTasks(state);
}

/**
 * Ends every background task (the runner detached or the sandbox is gone).
 *
 * @param state - Fold state.
 */
function clearTasks(state: FoldState): void {
  if (state.tasks.size === 0) return;
  state.tasks.clear();
  state.tasksView = null;
}

/**
 * Applies a tool call: a lone item, or (rich) a member of the group of the
 * turn's consecutive calls.
 *
 * @param state - Fold state.
 * @param event - The `tool.call` event.
 */
function applyToolCall(state: FoldState, event: SessionEvent & { type: 'tool.call' }): void {
  const { kind, command, description, paths, ...call } = event.payload;
  const key = `${call.turnId}:${call.toolCallId}`;
  const running = call.turnId === state.activeTurnId;
  const item: ToolCallItem = {
    key: `e${event.seq}`,
    seq: event.seq,
    ts: event.ts,
    ...call,
    kind: 'tool-call',
    toolKind: kind,
    command: command ?? null,
    description: description ?? null,
    paths: paths ?? [],
    status: running ? 'running' : 'interrupted',
    output: null,
    truncated: false,
    blobKey: null,
    resultSeq: null,
    endedAt: null,
    exitCode: null,
    files: [],
  };
  if (running) addOpen(state.openCalls, call.turnId, key);
  if (!state.rich) {
    state.toolCalls.set(key, { row: push(state, item), call: -1 });
    return;
  }
  state.fresh.add(item);
  const lastIndex = state.items.length - 1;
  const last = state.items[lastIndex];
  if (last?.kind === 'tool-group' && last.turnId === call.turnId) {
    const group = own<ToolGroupItem>(state, lastIndex);
    const calls = [...group.calls, item];
    state.fresh.add(calls);
    group.calls = calls;
    state.toolCalls.set(key, { row: lastIndex, call: calls.length - 1 });
    return;
  }
  const calls = [item];
  state.fresh.add(calls);
  const row = push(state, {
    key: item.key,
    seq: item.seq,
    ts: item.ts,
    kind: 'tool-group',
    turnId: call.turnId,
    calls,
  });
  state.toolCalls.set(key, { row, call: 0 });
}

/**
 * Applies the end of a turn: the "Worked for" line (no rich data), or the
 * completion of the turn's head.
 *
 * @param state - Fold state.
 * @param event - The `turn.completed` event.
 */
function applyTurnCompleted(
  state: FoldState,
  event: SessionEvent & { type: 'turn.completed' },
): void {
  const { turnId, stopReason, usage } = event.payload;
  if (state.activeTurnId === turnId) setActiveTurn(state, null);
  const startedAt = state.turnStarts.get(turnId) ?? null;
  const base = { key: `e${event.seq}`, seq: event.seq, ts: event.ts };
  if (!state.rich) {
    push(state, { ...base, kind: 'turn-end', turnId, stopReason, usage, startedAt });
    return;
  }
  const index = state.turns.get(turnId);
  if (index === undefined) {
    const head: TurnItem = {
      ...base,
      kind: 'turn',
      turnId,
      startedAt,
      endedAt: event.ts,
      stopReason,
      usage,
      finalMessageKey: null,
    };
    state.turns.set(turnId, push(state, head));
    return;
  }
  Object.assign(own<TurnItem>(state, index), { endedAt: event.ts, stopReason, usage });
}

/**
 * Applies a plan update: creates the plan card of the plan id and turn, or
 * replaces its steps. A new card is ended at once when its turn is not the
 * one running, or the session ended (as a tool call is `interrupted`).
 *
 * @param state - Fold state.
 * @param event - The `plan.updated` event.
 */
function applyPlan(state: FoldState, event: SessionEvent & { type: 'plan.updated' }): void {
  const { turnId, planId, entries, explanation } = event.payload;
  const id = JSON.stringify([turnId, planId]);
  const index = state.plans.get(id);
  if (index !== undefined) {
    Object.assign(own<PlanItem>(state, index), { entries, explanation, updatedSeq: event.seq });
    return;
  }
  const ended = state.terminal !== null || (turnId !== null && turnId !== state.activeTurnId);
  const item: PlanItem = {
    key: `e${event.seq}`,
    seq: event.seq,
    ts: event.ts,
    kind: 'plan',
    turnId,
    planId,
    entries,
    explanation,
    updatedSeq: event.seq,
    ended,
  };
  const row = push(state, item);
  state.plans.set(id, row);
  if (ended) return;
  let open = state.openPlans.get(turnId);
  if (open === undefined) {
    open = new Set();
    state.openPlans.set(turnId, open);
  }
  open.add(row);
}

/**
 * Applies a background task event (the rules of the protocol's
 * `runningTasks`). Tasks are replaced, never changed in place.
 *
 * @param state - Fold state.
 * @param event - A `task.*` event.
 */
function applyTask(
  state: FoldState,
  event: SessionEvent & { type: 'task.started' | 'task.updated' | 'task.ended' },
): void {
  switch (event.type) {
    case 'task.started': {
      const { taskId, kind, title, command, canStop, toolCallId } = event.payload;
      state.tasks.delete(taskId);
      state.tasks.set(taskId, {
        taskId,
        kind,
        title,
        command,
        summary: null,
        canStop,
        toolCallId,
        seq: event.seq,
        startedAt: event.ts,
      });
      break;
    }
    case 'task.updated': {
      const task = state.tasks.get(event.payload.taskId);
      if (task === undefined) return;
      const { title, summary } = event.payload;
      state.tasks.set(task.taskId, {
        ...task,
        title: title ?? task.title,
        summary: summary === undefined ? task.summary : summary,
      });
      break;
    }
    case 'task.ended':
      if (!state.tasks.delete(event.payload.taskId)) return;
      break;
  }
  state.tasksView = null;
}

/**
 * Applies one event to the fold state.
 *
 * @param state - Fold state, mutated.
 * @param event - Next event in seq order.
 */
function applyEvent(state: FoldState, event: SessionEvent): void {
  const base = { key: `e${event.seq}`, seq: event.seq, ts: event.ts };
  switch (event.type) {
    case 'session.created': {
      const { repoUrl, driver } = event.payload;
      push(state, {
        ...base,
        kind: 'note',
        noteKind: 'created',
        text: `Session created (driver ${driver})`,
        detail: repoUrl,
      });
      return;
    }
    case 'session.transferred': {
      const { fromEmail, toEmail, actorEmail, actorId, fromUserId, note } = event.payload;
      const actor = actorId === fromUserId ? fromEmail : `${actorEmail} (for ${fromEmail})`;
      push(state, {
        ...base,
        kind: 'note',
        noteKind: 'handoff',
        text: `${actor} handed off this session to ${toEmail}`,
        detail: note,
      });
      return;
    }
    case 'session.handoff': {
      const { action, actorEmail, toEmail, fromEmail, note } = event.payload;
      const text = {
        requested: `${actorEmail} requested a handoff to ${toEmail}`,
        accepted: `${toEmail} accepted the handoff from ${fromEmail}`,
        declined: `${toEmail} declined the handoff from ${fromEmail}`,
        cancelled: `${actorEmail} cancelled the handoff to ${toEmail}`,
        expired: `The handoff from ${fromEmail} to ${toEmail} expired`,
      }[action];
      push(state, {
        ...base,
        kind: 'note',
        noteKind: 'handoff',
        text,
        detail: action === 'accepted' ? note : null,
      });
      return;
    }
    case 'session.continued_from':
    case 'session.continued_in':
      push(state, {
        ...base,
        kind: 'note',
        noteKind: 'handoff',
        text:
          event.type === 'session.continued_from'
            ? 'Continued from previous session'
            : 'Continued in new session',
        detail: null,
        sessionLink: event.payload.sessionId,
      });
      return;
    case 'session.restarted':
      state.terminal = null;
      push(state, {
        ...base,
        kind: 'note',
        noteKind: 'created',
        text: 'Sandbox restarting',
        detail: null,
      });
      return;
    case 'session.sleeping':
      push(state, {
        ...base,
        kind: 'note',
        noteKind: 'ready',
        text: 'Sandbox went to sleep',
        detail: null,
      });
      return;
    case 'session.ready': {
      const { workdir, runnerVersion } = event.payload;
      const detail = `${workdir} · runner ${runnerVersion}`;
      push(state, { ...base, kind: 'note', noteKind: 'ready', text: 'Agent ready', detail });
      return;
    }
    case 'workspace.cloning':
      push(state, {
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
      push(state, {
        ...base,
        kind: 'note',
        noteKind: 'workspace',
        text: 'Workspace ready',
        detail,
      });
      return;
    }
    case 'user.message':
      state.prompts.set(event.payload.commandId, {
        ...base,
        kind: 'user-message',
        ...event.payload,
      });
      return;
    case 'prompt.edited': {
      const { promptCommandId, text, attachments } = event.payload;
      const prompt = state.prompts.get(promptCommandId);
      if (prompt !== undefined)
        state.prompts.set(promptCommandId, { ...prompt, text, attachments });
      return;
    }
    case 'prompts.reordered': {
      const prompts = event.payload.promptCommandIds.flatMap((id) => state.prompts.get(id) ?? []);
      if (prompts.length === state.prompts.size) {
        state.prompts = new Map(prompts.map((prompt) => [prompt.commandId, prompt]));
      }
      return;
    }
    case 'prompt.cancelled':
      state.prompts.delete(event.payload.commandId);
      if (
        event.payload.reason === 'budget_exhausted' ||
        event.payload.reason === 'admission_unavailable'
      ) {
        push(state, {
          ...base,
          kind: 'error',
          turnId: null,
          code: event.payload.reason,
          fatal: false,
          message:
            event.payload.reason === 'budget_exhausted'
              ? 'Queued message cancelled because a usage limit was reached.'
              : 'Could not verify the usage budget. Send the message again to retry.',
        });
      }
      return;
    case 'turn.started': {
      const { turnId } = event.payload;
      setActiveTurn(state, turnId);
      state.turnStarts.set(turnId, event.ts);
      // Older runners omitted commandId and started prompts in acceptance order.
      const commandId = event.payload.commandId ?? state.prompts.keys().next().value;
      const prompt = commandId === undefined ? undefined : state.prompts.get(commandId);
      if (prompt !== undefined) {
        state.prompts.delete(prompt.commandId);
        push(state, prompt);
      }
      if (state.rich && !state.turns.has(turnId)) {
        const head: TurnItem = {
          ...base,
          kind: 'turn',
          turnId,
          startedAt: event.ts,
          endedAt: null,
          stopReason: null,
          usage: null,
          finalMessageKey: null,
        };
        state.turns.set(turnId, push(state, head));
      }
      return;
    }
    case 'assistant.delta':
    case 'reasoning.delta': {
      const kind = event.type === 'assistant.delta' ? 'assistant-message' : 'reasoning';
      const { turnId, messageId, text } = event.payload;
      const id = `${kind}:${turnId}:${messageId}`;
      const index = state.texts.get(id);
      if (index !== undefined) {
        const existing = own<TextItem>(state, index);
        existing.text += text;
        return;
      }
      state.texts.set(
        id,
        push(state, { ...base, kind, turnId, messageId, text, streaming: false }),
      );
      const head = kind === 'assistant-message' ? state.turns.get(turnId) : undefined;
      if (head !== undefined) own<TurnItem>(state, head).finalMessageKey = base.key;
      return;
    }
    case 'tool.call':
      applyToolCall(state, event);
      return;
    case 'tool.updated': {
      const { turnId, toolCallId, title, input, command, description, paths } = event.payload;
      const patch: Partial<ToolCallItem> = {};
      if (title !== undefined) patch.title = title;
      if (input !== undefined) patch.input = input;
      if (command !== undefined) patch.command = command;
      if (description !== undefined) patch.description = description;
      if (paths !== undefined) patch.paths = paths;
      updateCall(state, `${turnId}:${toolCallId}`, patch);
      return;
    }
    case 'tool.result': {
      const { turnId, toolCallId, status, output, truncated, blobKey, exitCode, files } =
        event.payload;
      const key = `${turnId}:${toolCallId}`;
      const found = updateCall(state, key, {
        status,
        output,
        truncated,
        blobKey,
        resultSeq: event.seq,
        endedAt: event.ts,
        exitCode: exitCode ?? null,
        files: files ?? [],
      });
      if (found) state.openCalls.get(turnId)?.delete(key);
      return;
    }
    case 'plan.updated':
      applyPlan(state, event);
      return;
    case 'task.started':
    case 'task.updated':
    case 'task.ended':
      applyTask(state, event);
      return;
    case 'files.changed': {
      const { turnId, files, totalFiles, linesAdded, linesRemoved } = event.payload;
      const item: FilesChangedItem = {
        ...base,
        kind: 'files-changed',
        turnId,
        files,
        totalFiles,
        linesAdded,
        linesRemoved,
      };
      push(state, item);
      return;
    }
    case 'permission.requested': {
      const { turnId, requestId } = event.payload;
      const pending = turnId === state.activeTurnId;
      if (pending) addOpen(state.openPermissions, turnId, requestId);
      const item: PermissionItem = {
        ...base,
        ...event.payload,
        kind: 'permission',
        state: pending ? 'pending' : 'abandoned',
        resolution: null,
      };
      state.permissions.set(requestId, push(state, item));
      return;
    }
    case 'permission.resolved': {
      const { turnId, requestId, decision, optionId, source } = event.payload;
      const index = state.permissions.get(requestId);
      if (index === undefined || state.items[index]?.kind !== 'permission') return;
      Object.assign(own<PermissionItem>(state, index), {
        state: 'resolved',
        resolution: { decision, optionId, source },
      });
      state.openPermissions.get(turnId)?.delete(requestId);
      return;
    }
    case 'turn.completed':
      applyTurnCompleted(state, event);
      return;
    case 'action.refused':
      // The refused call is the failed tool row just above; this marks why.
      push(state, {
        ...base,
        kind: 'note',
        noteKind: 'refused',
        text: 'Action refused in Auto',
        detail: event.payload.reason ?? 'Claude Code judged it dangerous',
      });
      return;
    case 'agent.error': {
      const { turnId, message, code, fatal } = event.payload;
      const item: ErrorItem = { ...base, kind: 'error', turnId, message, code, fatal };
      push(state, item);
      return;
    }
    case 'session.detached':
      state.prompts.clear();
      clearTasks(state);
      push(state, {
        ...base,
        kind: 'note',
        noteKind: 'detached',
        text: 'Runner detached',
        detail: event.payload.reason,
      });
      return;
    case 'network.denied': {
      const { host, port } = event.payload;
      push(state, {
        ...base,
        kind: 'note',
        noteKind: 'network',
        text: 'Network access blocked',
        detail: `${host.includes(':') ? `[${host}]` : host}:${String(port)} is not on the sandbox's allowlist`,
      });
      return;
    }
    case 'session.recovering':
      clearRuntime(state);
      push(state, {
        ...base,
        kind: 'note',
        noteKind: 'history',
        text: 'Recovering session',
        detail: event.payload.message,
      });
      return;
    case 'session.history_incomplete':
      push(state, {
        ...base,
        kind: 'note',
        noteKind: 'history',
        text: 'History may be incomplete',
        detail: event.payload.message,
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
    case 'session.configured':
    case 'agent.models':
    case 'usage.updated':
      return;
  }
}
