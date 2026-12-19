import {
  BOARD_STATE_INFO,
  deriveBoardPlacement,
  type BoardTone,
  type SessionActivity,
  type SessionSummary,
} from '@app/protocol';
import { SESSION_ACTIVITY_LABELS, SESSION_ACTIVITY_TONES } from '../../lib/status';
import type { StatusTone } from '../../ui/tone';

/*
 * What a session row and its hover card show as the session's state
 * (docs/protocol.md "Activity"): a worker on the board shows its board
 * state (so the green "ready" check, the pink "Fixing CI" spinner and the
 * orange "Awaiting review" circle of the navigation preview), any other
 * session its activity.
 */

/** Shape of the 14px status icon of a row. */
export type SessionStateIcon = 'spinner' | 'circle' | 'message' | 'check' | 'failed' | 'stopped';

/** The state of a session as rows and hover cards draw it. */
export interface SessionDisplayState {
  /** Label ("Working", "Awaiting review", "Needs your input"). */
  label: string;
  /** Status hue of the label and icon. */
  tone: StatusTone;
  /** Icon shape. */
  icon: SessionStateIcon;
}

/** The design's hue of each board tone (SPEC.md "Status colours"). */
export const BOARD_TONE_HUES: Readonly<Record<BoardTone, StatusTone>> = {
  progress: 'blue',
  fixing: 'pink',
  attention: 'orange',
  success: 'green',
  danger: 'red',
  neutral: 'idle',
};

/** Icon of each activity, for sessions that are not on a board. */
const ACTIVITY_ICONS: Readonly<Record<SessionActivity, SessionStateIcon>> = {
  starting: 'spinner',
  working: 'spinner',
  needs_input: 'message',
  blocked: 'message',
  disconnected: 'stopped',
  idle: 'circle',
  failed: 'failed',
  stopping: 'spinner',
  stopped: 'stopped',
};

/**
 * Computes what a row shows for a session.
 *
 * @param session - Role, archive state, activity and pull request of the session.
 * @returns Label, hue and icon: the board state's for a worker on the board
 *   (not archived), the activity's otherwise.
 */
export function sessionDisplayState(
  session: Pick<SessionSummary, 'role' | 'archivedAt' | 'activity' | 'pullRequest'>,
): SessionDisplayState {
  const placement = deriveBoardPlacement({
    role: session.role,
    archived: session.archivedAt !== null,
    activity: session.activity,
    pullRequest: session.pullRequest,
  });
  if (placement === null) {
    return {
      label: SESSION_ACTIVITY_LABELS[session.activity],
      tone: SESSION_ACTIVITY_TONES[session.activity],
      icon: ACTIVITY_ICONS[session.activity],
    };
  }
  const info = BOARD_STATE_INFO[placement.state];
  const tone = BOARD_TONE_HUES[info.tone];
  let icon: SessionStateIcon = 'circle';
  if (placement.state === 'needs_input' || placement.state === 'blocked') icon = 'message';
  else if (placement.state === 'stopped' || placement.state === 'disconnected') icon = 'stopped';
  else if (info.inProgress) icon = 'spinner';
  else if (info.tone === 'success') icon = 'check';
  else if (info.tone === 'danger') icon = 'failed';
  return { label: info.label, tone, icon };
}

/**
 * Orders a project's sessions for the sidebar: pinned first (the most
 * recently pinned on top), then newest first, so rows do not jump while
 * sessions work.
 *
 * @param sessions - Active sessions, any order.
 * @returns A new sorted list.
 */
export function sidebarOrder(sessions: readonly SessionSummary[]): SessionSummary[] {
  return [...sessions].sort((a, b) => {
    if ((a.pinnedAt === null) !== (b.pinnedAt === null)) return a.pinnedAt === null ? 1 : -1;
    if (a.pinnedAt !== null && b.pinnedAt !== null && a.pinnedAt !== b.pinnedAt) {
      return Date.parse(b.pinnedAt) - Date.parse(a.pinnedAt);
    }
    return Date.parse(b.createdAt) - Date.parse(a.createdAt) || b.id.localeCompare(a.id);
  });
}

/**
 * Formats the time since an instant as the hover card's "7m ago".
 *
 * @param age - The short age (`formatAge`: "now", "7m", "2h").
 * @returns "now", or the age followed by "ago".
 */
export function agoLabel(age: string): string {
  return age === 'now' || age === '' ? age : `${age} ago`;
}
