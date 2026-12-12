import {
  sessionActivityEntries,
  type ActivityEntry,
  type SessionDetail,
  type SessionEvent,
} from '@app/protocol';
import { useMemo, useState, type CSSProperties } from 'react';
import { formatDateTime } from '../../../../lib/format';
import { SESSION_ACTIVITY_TONES } from '../../../../lib/status';
import { useNow } from '../../../../lib/use-now';
import { cx } from '../../../../ui/cx';
import { Icon } from '../../../../ui/Icon';
import { TONE_BG_CLASS } from '../../../../ui/tone';
import { agoLabel } from './format';
import { PanelSection } from './PanelSection';

/** Rows shown before "Show all". */
export const ACTIVITY_VISIBLE_ROWS = 10;

/**
 * The 3px halo of the current state's dot, in the dot's colour at 22 %.
 *
 * @param hue - CSS variable of the dot's colour.
 * @returns The style.
 */
function halo(hue: string): CSSProperties {
  return { boxShadow: `0 0 0 3px color-mix(in srgb, var(${hue}) 22%, transparent)` };
}

/**
 * The label of a row, with the pull request it opened or linked as a link
 * ("Opened PR #95 ↗").
 *
 * @param props - The row and the pull request's page.
 * @returns The label.
 */
function Verb({ entry, pullRequestUrl }: { entry: ActivityEntry; pullRequestUrl: string | null }) {
  const linked = /^(.*?)(PR #\d+)$/.exec(entry.verb);
  const isPullRequest =
    entry.kind === 'pull_request_opened' || entry.kind === 'pull_request_linked';
  if (!isPullRequest || pullRequestUrl === null || linked === null) {
    return <span className={entry.current ? 'font-medium' : undefined}>{entry.verb}</span>;
  }
  return (
    <span>
      {linked[1]}
      <a
        href={pullRequestUrl}
        target="_blank"
        rel="noreferrer"
        className="inline-flex items-center gap-[3px] font-medium text-ink"
      >
        {linked[2]}
        <Icon name="external" size={12} />
      </a>
    </span>
  );
}

/** Props of {@link ActivitySection}. */
export interface ActivitySectionProps {
  /** The session, for its current state (the first row). */
  session: SessionDetail;
  /** Its events in seq order, or null when the page does not hold them. */
  events: readonly SessionEvent[] | null;
  /** Page of its pull request, linked from "Opened PR #95"; null when unknown. */
  pullRequestUrl: string | null;
}

/**
 * The "Activity" section (SPEC.md "Side panel sections"): the session's
 * current state, then what it did, newest first, from the protocol's
 * `sessionActivityEntries`. Times tick every minute; long details are
 * clipped with an ellipsis and given whole in a tooltip.
 *
 * @param props - See {@link ActivitySectionProps}.
 * @returns The section.
 */
export function ActivitySection({ session, events, pullRequestUrl }: ActivitySectionProps) {
  const now = useNow(60_000);
  const [all, setAll] = useState(false);
  const entries = useMemo(() => sessionActivityEntries(events ?? [], session), [events, session]);
  const shown = all ? entries : entries.slice(0, ACTIVITY_VISIBLE_ROWS);
  const hue = SESSION_ACTIVITY_TONES[session.activity];
  return (
    <PanelSection title="Activity" gap="rows">
      <ol aria-label="Activity" className="m-0 flex list-none flex-col p-0">
        {shown.map((entry, index) => {
          const text = entry.detail === null ? entry.verb : `${entry.verb} ${entry.detail}`;
          return (
            <li
              key={entry.seq === null ? 'current' : `${String(entry.seq)}-${String(index)}`}
              className="grid h-10 grid-cols-[6px_minmax(0,1fr)_auto] items-center gap-x-3"
            >
              <span
                aria-hidden="true"
                className={cx(
                  'size-1.5 rounded-full',
                  entry.current ? TONE_BG_CLASS[hue] : 'bg-ink-3',
                )}
                style={
                  entry.current
                    ? halo(hue === 'idle' ? '--color-ink-3' : `--color-${hue}`)
                    : undefined
                }
              />
              <span className="clip text-ui text-ink" title={text}>
                <Verb entry={entry} pullRequestUrl={pullRequestUrl} />
                {entry.detail !== null && <span className="text-ink-3"> {entry.detail}</span>}
              </span>
              <time
                dateTime={entry.at}
                title={formatDateTime(entry.at)}
                className="mono num text-meta whitespace-nowrap text-ink-3"
              >
                {agoLabel(entry.at, now)}
              </time>
            </li>
          );
        })}
      </ol>
      {entries.length > ACTIVITY_VISIBLE_ROWS && (
        <button
          type="button"
          aria-expanded={all}
          onClick={() => {
            setAll(!all);
          }}
          className="hov -mx-2 h-9 self-start rounded-control mobile:h-10 border-0 bg-transparent px-2 text-secondary text-ink-2"
        >
          {all ? 'Show less' : `Show all ${String(entries.length)}`}
        </button>
      )}
    </PanelSection>
  );
}
