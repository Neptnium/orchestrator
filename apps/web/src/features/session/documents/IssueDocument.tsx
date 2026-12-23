import {
  IssueDocumentRefSchema,
  type IssueTrackerKind,
  SOURCE_CONTROL_SETTINGS_PAGE_PATH,
} from '@app/protocol';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Link } from '@tanstack/react-router';
import { errorMessage } from '../../../lib/http';
import { formatRelativeTime } from '../../../lib/format';
import { cx } from '../../../ui/cx';
import { ISSUE_STATE_LOOK, issueStateOf } from '../../../ui/document-state';
import { Icon } from '../../../ui/Icon';
import { TONE_TEXT_CLASS } from '../../../ui/tone';
import { ReferenceBudget } from '../markdown/Markdown';
import { PanelMessage } from '../panels/files/PanelMessage';
import { issueRefOf } from './document-ref';
import { IssueGlyph } from './DocumentTabs';
import { ProviderMarkdown } from './ProviderMarkdown';
import { sessionIssueQuery } from './queries';

/** Display names of the trackers, for the provider link. */
const PROVIDER_NAMES: Readonly<Record<IssueTrackerKind | 'gitlab', string>> = {
  github: 'GitHub',
  gitlab: 'GitLab',
  jira: 'Jira',
  linear: 'Linear',
};

/** Props of {@link IssueDocument}. */
export interface IssueDocumentProps {
  /** Session id. */
  sessionId: string;
  /** Issue reference in the URL (its key without `#`). */
  issueRef: string;
}

/**
 * The issue a session was started from, in the center pane: its key, state
 * and title, the link to its tracker, labels and assignees, the body and
 * the first comments, read live from the tracker. Loading, a session with no
 * linked issue (or another one), and an unreachable tracker each have their
 * own state.
 *
 * @param props - See {@link IssueDocumentProps}.
 * @returns The view.
 */
export function IssueDocument({ sessionId, issueRef }: IssueDocumentProps) {
  const linked = useQuery(sessionIssueQuery(sessionId));
  const own = linked.data != null && issueRefOf(linked.data.key) === issueRef;
  const valid = IssueDocumentRefSchema.safeParse(issueRef).success;
  const query = useQuery(
    sessionIssueQuery(sessionId, valid && !own && !linked.isPending, issueRef),
  );
  const issue = own ? linked.data : query.data;
  // The body and the comments resolve their reference chips within one bound.
  const [references] = useState(() => new Set<string>());
  const reread = (): void => {
    void (own ? linked : query).refetch();
  };

  if (issue == null || issueRefOf(issue.key) !== issueRef) {
    let message;
    if (query.isError) {
      message = (
        <PanelMessage
          alert
          icon="info"
          title="Could not load the issue"
          description={errorMessage(query.error)}
          onRetry={() => void query.refetch()}
        />
      );
    } else if (valid && issue === undefined) {
      message = <PanelMessage busy title="Loading the issue…" />;
    } else {
      message = (
        <PanelMessage
          icon="info"
          title="Issue not found"
          description="It does not exist in this repository or its linked tracker, or the repository is private and not connected: connect it in Settings › Source control."
          action={
            <Link
              to={SOURCE_CONTROL_SETTINGS_PAGE_PATH}
              className="text-secondary text-ink-2 underline underline-offset-[3px] hover:text-ink mobile:py-3"
            >
              Settings › Source control
            </Link>
          }
        />
      );
    }
    return <div className="flex min-h-0 flex-1 flex-col">{message}</div>;
  }

  const state = issueStateOf(issue);
  const look = state === null ? null : ISSUE_STATE_LOOK[state];
  const more =
    issue.commentCount !== null && issue.commentCount > issue.comments.length
      ? issue.commentCount - issue.comments.length
      : 0;
  return (
    <ReferenceBudget value={references}>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <article className="mx-auto flex w-full max-w-[880px] min-w-0 flex-col gap-5 px-6 pt-6 pb-10 mobile:px-4 mobile:pt-4">
          <header className="flex min-w-0 flex-col gap-2.5">
            <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1">
              {look === null ? (
                <span className="inline-flex items-center gap-1.5 rounded-pill bg-selected px-2 py-0.5 text-meta font-medium text-ink-2">
                  <IssueGlyph size={12} />
                  {issue.status ?? 'Issue'}
                </span>
              ) : (
                <span
                  className={cx(
                    'inline-flex items-center gap-1.5 rounded-pill bg-selected px-2 py-0.5 text-meta font-medium',
                    TONE_TEXT_CLASS[look.tone],
                  )}
                >
                  <Icon name={look.icon} size={12} />
                  {look.label}
                </span>
              )}
              <span className="text-secondary text-ink-3">{issue.key}</span>
              <a
                href={issue.url}
                target="_blank"
                rel="noreferrer"
                className="hov ml-auto inline-flex h-7 flex-none items-center gap-1.5 rounded-control border border-line px-2.5 text-secondary text-ink-2 no-underline hover:text-ink mobile:h-10"
              >
                <Icon name="external" size={12} />
                Open in {PROVIDER_NAMES[issue.provider]}
              </a>
            </div>
            <h2 className="m-0 text-title font-semibold [overflow-wrap:anywhere] text-ink">
              {issue.title}
            </h2>
            {issue.publicRead === true && (
              <p role="note" className="m-0 text-secondary text-ink-3">
                Read from the public repository: no source control connection serves it.
              </p>
            )}
            <p className="m-0 flex flex-wrap items-center gap-x-2 gap-y-1 text-secondary text-ink-3">
              {issue.author !== null && <span className="text-ink-2">{issue.author}</span>}
              {issue.createdAt !== null && (
                <span title={issue.createdAt}>opened {formatRelativeTime(issue.createdAt)}</span>
              )}
              {issue.assignees.length > 0 && (
                <>
                  <span aria-hidden="true">·</span>
                  <span>
                    Assigned to <span className="text-ink-2">{issue.assignees.join(', ')}</span>
                  </span>
                </>
              )}
            </p>
            {issue.labels.length > 0 && (
              <ul aria-label="Labels" className="m-0 flex list-none flex-wrap gap-1.5 p-0">
                {issue.labels.map((label) => (
                  <li
                    key={label}
                    className="rounded-pill border border-line px-2 py-0.5 text-meta text-ink-2"
                  >
                    {label}
                  </li>
                ))}
              </ul>
            )}
          </header>
          <section aria-label="Description" className="min-w-0 border-t border-line pt-5">
            {issue.body.trim() === '' ? (
              <p className="m-0 text-secondary text-ink-4">No description provided.</p>
            ) : (
              <ProviderMarkdown
                sessionId={sessionId}
                url={issue.url}
                text={issue.body}
                rendered={issue.rendered}
                readAt={issue.readAt}
                onStale={reread}
              />
            )}
          </section>
          <section aria-label="Comments" className="flex min-w-0 flex-col gap-3">
            <h3 className="m-0 text-ui font-medium text-ink">
              Comments{' '}
              <span className="num font-normal text-ink-3">
                {issue.commentCount ?? issue.comments.length}
              </span>
            </h3>
            {issue.comments.length === 0 ? (
              <p className="m-0 text-secondary text-ink-4">No comments yet.</p>
            ) : (
              <ol className="m-0 flex list-none flex-col gap-3 p-0">
                {issue.comments.map((comment) => (
                  <li
                    key={comment.id}
                    className="min-w-0 rounded-card border border-line bg-surface"
                  >
                    <p className="m-0 flex items-center gap-2 border-b border-line px-4 py-2 text-secondary text-ink-3">
                      <span className="font-medium text-ink-2">{comment.author ?? 'Someone'}</span>
                      <span title={comment.createdAt}>{formatRelativeTime(comment.createdAt)}</span>
                    </p>
                    <div className="px-4 py-3">
                      {comment.body.trim() === '' ? (
                        <p className="m-0 text-secondary text-ink-4">(empty)</p>
                      ) : (
                        <ProviderMarkdown
                          sessionId={sessionId}
                          url={issue.url}
                          text={comment.body}
                          rendered={comment.rendered}
                          layout="chat"
                          readAt={issue.readAt}
                          onStale={reread}
                        />
                      )}
                    </div>
                  </li>
                ))}
              </ol>
            )}
            {more > 0 && (
              <a
                href={issue.url}
                target="_blank"
                rel="noreferrer"
                className="text-secondary text-ink-2"
              >
                {more} more {more === 1 ? 'comment' : 'comments'} in{' '}
                {PROVIDER_NAMES[issue.provider]}
              </a>
            )}
          </section>
        </article>
      </div>
    </ReferenceBudget>
  );
}
