import { sessionDisplayTitle, type SessionSummary } from '@app/protocol';
import { formatAge, formatDateTime } from '../../lib/format';
import { AgentBadge } from '../../ui/AgentBadge';
import { cx } from '../../ui/cx';
import { Icon } from '../../ui/Icon';
import { Spinner } from '../../ui/Spinner';
import { TONE_TEXT_CLASS } from '../../ui/tone';
import { agoLabel, sessionDisplayState } from './session-state';
import { PullRequestStateIcon } from '../../ui/PullRequestStateIcon';
import { PULL_REQUEST_STATE_LOOK } from '../../ui/document-state';

/** Props of {@link SessionPreview}. */
export interface SessionPreviewProps {
  /** The session. */
  session: SessionSummary;
  /** Current time, for "7m ago". */
  now: number;
}

/**
 * Content of a session's hover card (SPEC.md "Hover card"): the board card's
 * rows without its inner border. Agent badge and title, branch, pull request
 * when there is one, then the status line (spinner while it runs, the state
 * in its hue, the time since the last activity).
 *
 * @param props - Session and current time.
 * @returns The card content.
 */
export function SessionPreview({ session, now }: SessionPreviewProps) {
  const state = sessionDisplayState(session);
  const lastActivity = session.lastActivityAt ?? session.updatedAt;
  return (
    <div className="flex flex-col gap-2.5">
      <div className="flex items-start gap-2.5">
        <AgentBadge
          agent={session.role === 'orchestrator' ? 'orchestrator' : session.driver}
          size={22}
        />
        <span className="min-w-0 text-ui font-semibold break-words text-ink">
          {sessionDisplayTitle(session)}
        </span>
      </div>
      {session.branch !== null && (
        <div className="flex min-w-0 items-center gap-2 text-ink-3">
          <Icon name="branch" size={14} className="flex-none" />
          <span className="mono clip text-code" title={session.branch}>
            {session.branch}
          </span>
        </div>
      )}
      {session.pullRequest !== null && (
        <div className="flex items-center gap-2">
          <PullRequestStateIcon state={session.pullRequest.state} size={14} />
          <span className="text-ui font-medium text-ink">
            <span className="sr-only">
              {PULL_REQUEST_STATE_LOOK[session.pullRequest.state].label} pull request{' '}
            </span>
            #{session.pullRequest.number}
          </span>
        </div>
      )}
      <div className="flex items-center gap-2 text-secondary">
        {state.icon === 'spinner' && <Spinner tone={state.tone} />}
        <span className={cx('font-medium', TONE_TEXT_CLASS[state.tone])}>{state.label}</span>
        <time
          dateTime={lastActivity}
          title={formatDateTime(lastActivity)}
          className="num ml-auto text-ink-3"
        >
          {agoLabel(formatAge(lastActivity, now))}
        </time>
      </div>
    </div>
  );
}
