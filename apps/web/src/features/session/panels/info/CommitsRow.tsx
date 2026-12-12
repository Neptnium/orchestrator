import { sessionActivityEntries, type PullRequestDetail, type SessionEvent } from '@app/protocol';
import { useId, useMemo, useState } from 'react';
import { formatDateTime } from '../../../../lib/format';
import { useNow } from '../../../../lib/use-now';
import { Icon } from '../../../../ui/Icon';
import { agoLabel, counted } from './format';

/** One commit of the list the row opens. */
export interface CommitItem {
  /** Stable key. */
  key: string;
  /** First line of the message (or the short id when it has none). */
  subject: string;
  /** Author date, or null. */
  at: string | null;
  /** Short id, or null when only the subject is known. */
  shortSha: string | null;
  /** Page of the commit on the git host, or null. */
  url: string | null;
}

/** What the commits row says. */
export interface CommitsSummary {
  /** Number of commits. */
  count: number;
  /** Lines added, or null when unknown. */
  additions: number | null;
  /** Lines removed, or null when unknown. */
  deletions: number | null;
  /** The commits, newest first. */
  items: CommitItem[];
}

/**
 * The commits of the session's branch: the pull request's when there is
 * one (with its line counts), else the ones its pushes listed (the
 * Activity's "Committed" rows, so a rebase does not count a commit twice).
 *
 * @param detail - The pull request, or null.
 * @param events - The session's events, or null when not available.
 * @returns The summary, or null when nothing was pushed.
 */
export function commitsOf(
  detail: PullRequestDetail | null,
  events: readonly SessionEvent[] | null,
): CommitsSummary | null {
  if (detail !== null) {
    const count = detail.commitCount ?? detail.commits.length;
    if (count === 0) return null;
    return {
      count,
      additions: detail.additions,
      deletions: detail.deletions,
      items: [...detail.commits].reverse().map((commit) => ({
        key: commit.sha,
        subject: commit.subject === '' ? commit.sha.slice(0, 7) : commit.subject,
        at: commit.authoredAt,
        shortSha: commit.sha.slice(0, 7),
        url: commit.url,
      })),
    };
  }
  const items = sessionActivityEntries(events ?? [], null, Number.MAX_SAFE_INTEGER)
    .filter((entry) => entry.kind === 'committed')
    .map((entry, index) => ({
      key: `${String(entry.seq)}-${String(index)}`,
      subject: entry.detail ?? '',
      at: entry.at,
      shortSha: null,
      url: null,
    }));
  return items.length === 0
    ? null
    : { count: items.length, additions: null, deletions: null, items };
}

/**
 * The commits row of SPEC.md ("3 commits pushed +862 −0 ›"). Its chevron
 * opens the list of the commits, newest first, each linking to the git host
 * when the pull request gives its page.
 *
 * @param props - The pull request and the session's events.
 * @returns The row, or nothing when no commit was pushed.
 */
export function CommitsRow({
  detail,
  events,
}: {
  detail: PullRequestDetail | null;
  events: readonly SessionEvent[] | null;
}) {
  const [open, setOpen] = useState(false);
  const listId = useId();
  const now = useNow(60_000);
  const summary = useMemo(() => commitsOf(detail, events), [detail, events]);
  if (summary === null) return null;
  const lines = summary.additions !== null || summary.deletions !== null;
  return (
    <div className="flex flex-col">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={listId}
        onClick={() => {
          setOpen(!open);
        }}
        className="hov -mx-2 flex h-11 w-[calc(100%+16px)] items-center gap-2.5 rounded-control border-0 bg-transparent px-2 text-left text-ui text-ink"
      >
        <Icon name="commit" size={16} className="flex-none text-ink-3" />
        <span>{counted(summary.count, 'commit')}</span>
        <span className="text-secondary text-ink-3">pushed</span>
        {lines && (
          <span className="mono num ml-auto text-[13px]">
            <span className="text-green">+{(summary.additions ?? 0).toLocaleString('en-US')}</span>{' '}
            <span className="text-red">−{(summary.deletions ?? 0).toLocaleString('en-US')}</span>
            <span className="v2-sr-only"> lines</span>
          </span>
        )}
        <Icon
          name={open ? 'chevron-down' : 'chevron-right'}
          size={14}
          className={lines ? 'flex-none text-ink-3' : 'ml-auto flex-none text-ink-3'}
        />
      </button>
      <ol
        id={listId}
        hidden={!open}
        aria-label="Commits"
        className="m-0 flex list-none flex-col p-0"
      >
        {summary.items.map((commit) => (
          <li
            key={commit.key}
            className="grid min-h-9 grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-3 mobile:min-h-11"
          >
            {commit.shortSha === null ? (
              <Icon name="commit" size={12} className="text-ink-4" />
            ) : commit.url === null ? (
              <span className="mono text-meta text-ink-3">{commit.shortSha}</span>
            ) : (
              <a
                href={commit.url}
                target="_blank"
                rel="noreferrer"
                className="mono text-meta text-ink-2 hover:text-ink mobile:py-3"
                aria-label={`Commit ${commit.shortSha} on the git host`}
              >
                {commit.shortSha}
              </a>
            )}
            <span className="clip text-secondary text-ink" title={commit.subject}>
              {commit.subject}
            </span>
            {commit.at !== null && (
              <time
                dateTime={commit.at}
                title={formatDateTime(commit.at)}
                className="mono num text-meta whitespace-nowrap text-ink-3"
              >
                {agoLabel(commit.at, now)}
              </time>
            )}
          </li>
        ))}
      </ol>
    </div>
  );
}
