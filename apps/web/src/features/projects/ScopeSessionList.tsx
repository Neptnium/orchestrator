import type { SessionSummary } from '@app/protocol';
import { errorMessage } from '../../lib/http';
import { useNow } from '../../lib/use-now';
import { isBoolean, usePersistentState } from '../../shell/use-persistent-state';
import { cx } from '../../ui/cx';
import { Icon } from '../../ui/Icon';
import { sidebarOrder } from './session-state';
import { SessionRow } from './SessionRow';
import { useSidebarPins } from './queries';
import { pinOrder } from './use-sidebar';
import { MAX_SESSION_LIST_ROWS, NO_PROJECT } from '@app/protocol';

/** Rows shown before "Show more" (the navigation preview shows six). */
export const SESSION_ROWS_SHOWN = 6;

/** Refresh step of the row ages, in milliseconds. */
const AGE_RESOLUTION_MS = 60_000;

/** Props of {@link ScopeSessionList}. */
export interface ScopeSessionListProps {
  /** Stable key of the list, for its remembered "Show more" state. */
  id: string;
  /** Active sessions, any order; undefined while loading. */
  sessions: readonly SessionSummary[] | undefined;
  /** Error when the list could not be loaded. */
  error: unknown;
  /** Session of the current page, always shown. */
  selectedSessionId: string | null;
  /** Rows indented under a project row. */
  nested?: boolean;
  /** Text when there is no session. */
  emptyLabel?: string;
  /** Id of the list element (the project row's disclosure controls it). */
  listId?: string;
  /** Rows have pin and archive; false when the server cannot change sessions yet. */
  editable?: boolean;
}

/**
 * The session rows of a project or of the "Sessions" group: pinned first,
 * then newest first; the first {@link SESSION_ROWS_SHOWN} and the open
 * session, with "Show more" and "Show less" for the rest (remembered per
 * list). Loading, error and empty lines in their place.
 *
 * @param props - Sessions, selection, nesting and labels.
 * @returns The list.
 */
export function ScopeSessionList({
  id,
  sessions,
  error,
  selectedSessionId,
  nested = false,
  emptyLabel,
  listId,
  editable = true,
}: ScopeSessionListProps) {
  const { data: personal } = useSidebarPins();
  const now = useNow(AGE_RESOLUTION_MS);
  const [showAll, setShowAll] = usePersistentState(`sessions.${id}.showAll`, false, isBoolean);
  const indent = nested ? 'pl-6' : 'pl-2.5';
  if (sessions === undefined) {
    return error === null || error === undefined ? (
      <p id={listId} className={cx('m-0 py-1.5 pr-2.5 text-secondary text-ink-3', indent)}>
        Loading sessions…
      </p>
    ) : (
      <p
        id={listId}
        role="alert"
        className={cx('m-0 py-1.5 pr-2.5 text-secondary text-red', indent)}
      >
        Could not load sessions: {errorMessage(error)}
      </p>
    );
  }
  if (sessions.length === 0) {
    if (emptyLabel === undefined) return null;
    return (
      <p id={listId} className={cx('m-0 py-1.5 pr-2.5 text-secondary text-ink-3', indent)}>
        {emptyLabel}
      </p>
    );
  }
  const pins = new Map(
    personal?.pins.filter(({ kind }) => kind === 'session').map((pin) => [pin.id, pin]),
  );
  // The list API is bounded. An older pinned session can be outside that window.
  const oldest = sessions.reduce(
    (time, session) => Math.min(time, Date.parse(session.createdAt)),
    Infinity,
  );
  const known = new Set(sessions.map(({ id }) => id));
  const olderPins =
    sessions.length < MAX_SESSION_LIST_ROWS
      ? []
      : (personal?.sessions ?? []).filter(
          (session) =>
            (session.projectId ?? NO_PROJECT) === id &&
            !known.has(session.id) &&
            Date.parse(session.createdAt) <= oldest,
        );
  const ordered = sidebarOrder(
    [...sessions, ...olderPins].map((session) => ({
      ...session,
      pinnedAt: pins.get(session.id)?.pinnedAt ?? null,
    })),
  ).sort((a, b) => pinOrder(pins.get(a.id), pins.get(b.id)));
  const visible = showAll
    ? ordered
    : ordered.filter(
        (session, index) =>
          index < SESSION_ROWS_SHOWN || pins.has(session.id) || session.id === selectedSessionId,
      );
  const hidden = ordered.length - visible.length;
  return (
    <>
      <ul id={listId} className="m-0 flex list-none flex-col gap-0.5 p-0">
        {visible.map((session) => (
          <SessionRow
            key={session.id}
            session={session}
            now={now}
            nested={nested}
            editable={editable}
          />
        ))}
      </ul>
      {(hidden > 0 || (showAll && ordered.length > SESSION_ROWS_SHOWN)) && (
        <button
          type="button"
          aria-expanded={showAll}
          onClick={() => {
            setShowAll(!showAll);
          }}
          className={cx(
            'hov flex h-[30px] items-center gap-2 rounded-nav border-0 bg-transparent pr-2.5 text-left text-secondary text-ink-3 mobile:h-11',
            indent,
          )}
        >
          <Icon name={showAll ? 'chevron-up' : 'chevron-down'} size={12} />
          {showAll ? 'Show less' : `Show ${hidden} more`}
        </button>
      )}
    </>
  );
}
