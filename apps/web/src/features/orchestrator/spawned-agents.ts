import {
  BOARD_STATE_INFO,
  sessionDisplayTitle,
  spawnedWorkerStatus,
  spawnGroups,
  type BoardStateInfo,
  type SessionEvent,
  type SessionSummary,
  type SpawnGroupView,
  type SpawnedWorkerView,
} from '@app/protocol';
import type { ChatRow } from '../../shell/extensions';
import type { StatusTone } from '../../ui/tone';
import { BOARD_TONE_HUES } from '../board/board-state';

/*
 * The "Spawned N agents" block (docs/protocol.md "In the timelines"): the
 * protocol groups the `worker.spawned` events (`spawnGroups`), and each row
 * shows its worker's state now (`spawnedWorkerStatus`), read from the
 * project's sessions. Pure, so the rules are unit tested apart from the view.
 */

/**
 * The rows of an orchestrator's chat: one per spawn group, at its first
 * `worker.spawned` event.
 *
 * @param events - The session's events, in seq order.
 * @returns The rows; none for a log without `worker.spawned`.
 */
export function spawnRows(events: readonly SessionEvent[]): ChatRow[] {
  if (!events.some((event) => event.type === 'worker.spawned')) return [];
  return spawnGroups(events).map((group) => ({
    key: `spawn-${String(group.seq)}`,
    seq: group.seq,
    ts: group.ts,
    turnId: group.turnId,
    data: group,
  }));
}

/**
 * Reads a spawn group back from a row's data.
 *
 * @param data - `ChatRow.data` of a row from {@link spawnRows}.
 * @returns The group, or null when the data is not one.
 */
export function spawnGroupOf(data: unknown): SpawnGroupView | null {
  if (typeof data !== 'object' || data === null) return null;
  const { workers } = data as Partial<SpawnGroupView>;
  return Array.isArray(workers) && workers.length > 0 ? (data as SpawnGroupView) : null;
}

/**
 * The block's header ("Spawned 4 agents").
 *
 * @param count - Workers in the group.
 * @returns The label.
 */
export function spawnedLabel(count: number): string {
  return `Spawned ${String(count)} ${count === 1 ? 'agent' : 'agents'}`;
}

/** Glyph before a row's state (V2Conversation.html "Spawned agents"). */
export type SpawnedGlyph = 'spinner' | 'message' | 'check' | 'dot' | 'cross' | 'idle';

/** What a row shows. */
export interface SpawnedRowView {
  /** The worker's title now, or the one it was created with. */
  title: string;
  /** State label ("Working", "Archived", "Removed"), or null while unknown. */
  state: string | null;
  /** Hue of the glyph and the label. */
  hue: StatusTone;
  /** Glyph before the title. */
  glyph: SpawnedGlyph;
  /** False for a removed worker: there is no session to open. */
  linked: boolean;
}

/**
 * The glyph of a board state, as the conversation mockup draws a spawned
 * row: the spinner while something runs, the message icon when the user
 * must answer, the check circle once it is good, a dot for the other states
 * that wait on someone, a crossed circle when it failed, the idle circle.
 *
 * @param info - The state, from `spawnedWorkerStatus`.
 * @returns The glyph.
 */
export function spawnedGlyph(info: BoardStateInfo): SpawnedGlyph {
  if (info.inProgress) return 'spinner';
  if (info === BOARD_STATE_INFO.needs_input || info === BOARD_STATE_INFO.blocked) return 'message';
  switch (info.tone) {
    case 'success':
      return 'check';
    case 'attention':
      return 'dot';
    case 'danger':
      return 'cross';
    default:
      return 'idle';
  }
}

/**
 * What a row shows for a worker.
 *
 * @param worker - The worker, from its `worker.spawned` event.
 * @param session - Its session now; null after a 404; undefined while unknown.
 * @returns The row's view.
 */
export function spawnedRowView(
  worker: SpawnedWorkerView,
  session: SessionSummary | null | undefined,
): SpawnedRowView {
  if (session === undefined) {
    return { title: worker.title, state: null, hue: 'idle', glyph: 'idle', linked: true };
  }
  const info = spawnedWorkerStatus(session);
  return {
    title: session === null ? worker.title : sessionDisplayTitle(session),
    state: info.label,
    hue: BOARD_TONE_HUES[info.tone],
    glyph: spawnedGlyph(info),
    linked: session !== null,
  };
}
