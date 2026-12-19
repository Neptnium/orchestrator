import type { PullRequestDetail, PullRequestState } from '@app/protocol';
import type { ReactNode } from 'react';
import { formatRelativeTime } from '../../../lib/format';
import { cx } from '../../../ui/cx';
import { Icon } from '../../../ui/Icon';
import { TONE_TEXT_CLASS, type StatusTone } from '../../../ui/tone';

/** Label and tone of each pull request state. */
const STATES: Readonly<Record<PullRequestState, { label: string; tone: StatusTone }>> = {
  draft: { label: 'Draft', tone: 'idle' },
  open: { label: 'Open', tone: 'green' },
  merged: { label: 'Merged', tone: 'violet' },
  closed: { label: 'Closed', tone: 'red' },
};

/** Props of {@link PullRequestHeader}. */
export interface PullRequestHeaderProps {
  /** The pull request, as the server stored it. */
  pr: PullRequestDetail;
  /**
   * Controls beside the title (a merge control); nothing by default. The
   * header keeps their place on the title's row, wrapping under it when narrow.
   */
  actions?: ReactNode;
}

/**
 * The top of the pull request view (agent-orchestrator's PR tab header): the
 * state, `repository #number` and the link to the git host, then the title
 * with room for actions, then who opened it, when, the branches and the
 * commit count.
 *
 * @param props - See {@link PullRequestHeaderProps}.
 * @returns The `header` element.
 */
export function PullRequestHeader({ pr, actions }: PullRequestHeaderProps) {
  const state = STATES[pr.draft && pr.state === 'open' ? 'draft' : pr.state];
  const commits = pr.commitCount ?? pr.commits.length;
  return (
    <header className="flex min-w-0 flex-col gap-2.5 pt-6 pb-4 mobile:pt-4">
      <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1">
        <span
          className={cx(
            'inline-flex items-center gap-1.5 rounded-pill bg-selected px-2 py-0.5 text-meta font-medium',
            TONE_TEXT_CLASS[state.tone],
          )}
        >
          <Icon name="pull-request" size={12} />
          {state.label}
        </span>
        <span className="clip min-w-0 text-secondary text-ink-3">
          {pr.repository.name} #{pr.number}
        </span>
        <a
          href={pr.url}
          target="_blank"
          rel="noreferrer"
          className="hov ml-auto inline-flex h-7 flex-none items-center gap-1.5 rounded-control border border-line px-2.5 text-secondary text-ink-2 no-underline hover:text-ink mobile:h-10"
        >
          <Icon name="external" size={12} />
          Open on {pr.host === 'gitlab' ? 'GitLab' : 'GitHub'}
        </a>
      </div>
      <div className="flex min-w-0 flex-wrap items-start gap-x-4 gap-y-2.5">
        <h2 className="m-0 min-w-0 flex-1 basis-80 text-title font-semibold [overflow-wrap:anywhere] text-ink">
          {pr.title}
        </h2>
        {actions !== undefined && <div className="max-w-full flex-none">{actions}</div>}
      </div>
      <p className="m-0 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-secondary text-ink-3">
        {pr.author !== null && <span className="clip text-ink-2">{pr.author}</span>}
        <span title={pr.createdAt}>opened {formatRelativeTime(pr.createdAt)}</span>
        <span aria-hidden="true">·</span>
        <span className="mono inline-flex min-w-0 items-center gap-1.5 text-mono">
          <span className="clip">{pr.head.ref}</span>
          <Icon name="arrow-right" size={12} className="flex-none" />
          <span className="sr-only">into</span>
          <span className="clip">{pr.base.ref}</span>
        </span>
        {commits > 0 && (
          <>
            <span aria-hidden="true">·</span>
            <span className="num">
              {commits} {commits === 1 ? 'commit' : 'commits'}
            </span>
          </>
        )}
      </p>
    </header>
  );
}
