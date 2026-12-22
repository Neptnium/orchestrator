import type {
  EventPayload,
  PlanEntry,
  PromptSource,
  RunningTaskView,
  SessionStatus,
  ToolFileLines,
  ToolKind,
  ToolPath,
} from '@app/protocol';
import type { ChatRow } from '../../../shell/extensions';

/*
 * The display items of the session timeline, produced by the fold
 * (`fold.ts`) and drawn by the chat blocks. Items are immutable: the fold
 * replaces an item it changes, so a memoized row redraws only when its own
 * item changed.
 */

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
export type NoteKind =
  | 'created'
  | 'cloning'
  | 'workspace'
  | 'ready'
  | 'detached'
  | 'history'
  | 'network'
  | 'handoff'
  | 'refused';

/** A short informational line (session created, workspace ready, …). */
export interface NoteItem extends ItemBase {
  kind: 'note';
  noteKind: NoteKind;
  text: string;
  /** Secondary text (path, commit, driver), or null. */
  detail: string | null;
  /** Session at the other end of a continuation. */
  sessionLink?: string;
}

/** A prompt whose turn started, with metadata from its acceptance event. */
export interface UserMessageItem extends ItemBase {
  kind: 'user-message';
  /** Account that sent this prompt. */
  authorId?: string;
  text: string;
  commandId: string;
  /** Where the prompt comes from when the user did not type it; absent: the user typed it. */
  source?: PromptSource;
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
 * Status of a tool call. `interrupted` means the turn or the session ended
 * before a result arrived.
 */
export type ToolCallStatus = 'running' | 'completed' | 'failed' | 'interrupted';

/** A tool call and, once it arrives, its result. */
export interface ToolCallItem extends ItemBase {
  kind: 'tool-call';
  turnId: string;
  toolCallId: string;
  name: string;
  /** Latest title (`tool.updated` replaces it). */
  title: string;
  toolKind: ToolKind;
  input: unknown;
  /** Shell command of an `execute` call, or null when not reported. */
  command: string | null;
  /** The agent's short description of the call, or null. */
  description: string | null;
  /** Files the call touches, as the agent reported them; empty when none is known. */
  paths: readonly ToolPath[];
  status: ToolCallStatus;
  /** Output text (possibly truncated), or null before the result. */
  output: string | null;
  truncated: boolean;
  blobKey: string | null;
  /** Seq of the `tool.result` event, or null before the result. */
  resultSeq: number | null;
  /** Timestamp of the `tool.result` event, for the call's duration; null before it. */
  endedAt: string | null;
  /** Exit code of a command, when reported. */
  exitCode: number | null;
  /** Lines the call wrote, per file; empty when none is known. */
  files: readonly ToolFileLines[];
}

/**
 * Consecutive tool calls of one turn, drawn as one "Ran N tool calls" line
 * (or the call's own line when there is one). Only in rich timelines.
 */
export interface ToolGroupItem extends ItemBase {
  kind: 'tool-group';
  turnId: string;
  /** The calls, in order; never empty. */
  calls: readonly ToolCallItem[];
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

/** End of a turn, as a line after its items (timelines without rich data). */
export interface TurnEndItem extends ItemBase {
  kind: 'turn-end';
  turnId: string;
  /** Timestamp of the turn's `turn.started` event, or null when it is missing. */
  startedAt: string | null;
  stopReason: EventPayload<'turn.completed'>['stopReason'];
  usage: EventPayload<'turn.completed'>['usage'];
}

/**
 * Head of a turn in a rich timeline, at the position of its `turn.started`:
 * once the turn completed, the "Worked for 52s" line that folds the turn's
 * steps.
 */
export interface TurnItem extends ItemBase {
  kind: 'turn';
  turnId: string;
  /** Timestamp of `turn.started`, or null when the log has none. */
  startedAt: string | null;
  /** Timestamp of `turn.completed`, or null while the turn has not completed. */
  endedAt: string | null;
  /** Stop reason, once completed. */
  stopReason: EventPayload<'turn.completed'>['stopReason'] | null;
  /** Token usage, once completed and when reported. */
  usage: EventPayload<'turn.completed'>['usage'];
  /** Key of the turn's last assistant message (shown under the fold), or null. */
  finalMessageKey: string | null;
}

/**
 * The agent's plan: one card per plan id and turn, at the position of the
 * turn's first update of that plan, showing its latest steps.
 */
export interface PlanItem extends ItemBase {
  kind: 'plan';
  /** Turn of the updates, or null for a plan reported between turns. */
  turnId: string | null;
  planId: string;
  /** Latest steps; empty when the agent removed the plan. */
  entries: readonly PlanEntry[];
  /** The agent's note about the plan, or null. */
  explanation: string | null;
  /** Seq of the latest update. */
  updatedSeq: number;
  /**
   * Whether nothing updates the plan any more: its turn ended (or was not
   * running when the plan arrived), or the session did. A step the plan
   * leaves `in_progress` then did not finish, and is not drawn as running.
   */
  ended: boolean;
}

/** The files a turn changed (`files.changed`), at the end of the turn. */
export interface FilesChangedItem extends ItemBase {
  kind: 'files-changed';
  turnId: string;
  files: EventPayload<'files.changed'>['files'];
  /** Changed files, including those beyond `files`. */
  totalFiles: number;
  linesAdded: number;
  linesRemoved: number;
}

/** An error reported by the agent or the runner. */
export interface ErrorItem extends ItemBase {
  kind: 'error';
  /** Turn the error happened in, or null. */
  turnId: string | null;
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

/**
 * A row a registered chat block derived from the events (`ChatBlock.rows`),
 * placed by seq among the fold's items (`chat-blocks.ts`).
 */
export interface BlockItem extends ItemBase {
  kind: 'block';
  /** Id of the chat block that draws it. */
  blockId: string;
  /** Turn of the row, or null. */
  turnId: string | null;
  /** The block's row. */
  row: ChatRow;
}

/** One entry of the session timeline. */
export type TimelineItem =
  | BlockItem
  | NoteItem
  | UserMessageItem
  | TextItem
  | ToolCallItem
  | ToolGroupItem
  | PermissionItem
  | TurnEndItem
  | TurnItem
  | PlanItem
  | FilesChangedItem
  | ErrorItem
  | TerminalItem;

/** Result of the fold: what the chat draws. */
export interface Timeline {
  /** Items in display order. Prompts appear at the start of their turn. */
  items: readonly TimelineItem[];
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
  /**
   * Whether the log carries rich-timeline data (plan, title updates,
   * commands, paths, tasks, files changed). Without it the items are exactly
   * those of the timeline before the rich blocks: one line per tool call and
   * a "Worked for" line after each turn.
   */
  rich: boolean;
  /** Background tasks running now, oldest first (as `runningTasks` lists them). */
  tasks: readonly RunningTaskView[];
}
