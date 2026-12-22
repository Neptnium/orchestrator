import {
  type CheckState,
  type PullRequestDetail,
  type PullRequestFile,
  type PullRequestReviewState,
  type SessionDetail,
  SOURCE_CONTROL_SETTINGS_PAGE_PATH,
} from '@app/protocol';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState, type ReactNode } from 'react';
import { ApiRequestError, errorMessage } from '../../../lib/http';
import { formatRelativeTime } from '../../../lib/format';
import { useShellLayout } from '../../../shell/layout';
import { cx } from '../../../ui/cx';
import { Icon } from '../../../ui/Icon';
import { SegmentedControl } from '../../../ui/SegmentedControl';
import { TONE_TEXT_CLASS, type StatusTone } from '../../../ui/tone';
import { useFilesView } from '../panels/files/files-view';
import { PanelMessage } from '../panels/files/PanelMessage';
import { FILES_TAB_ID } from '../panels/files/use-open-in-files';
import { RetryButton } from '../panels/info/PullRequestSection';
import { usePullRequest } from '../panels/info/use-pull-request';
import { issueRefOf, type DocumentRef } from './document-ref';
import { IssueGlyph } from './DocumentTabs';
import { MergeControl } from '../merge/MergeControl';
import { ProviderMarkdown } from './ProviderMarkdown';
import { PullRequestHeader } from './PullRequestHeader';
import { pullRequestDocumentQuery, sessionIssueQuery } from './queries';

/** Props of {@link PullRequestDocumentView}. */
export interface PullRequestDocumentViewProps {
  /** Session id. */
  sessionId: string;
  /** The session, once loaded. */
  session: SessionDetail | undefined;
  /** Number in the URL. */
  number: number;
  /** Opens another document (the linked issue). */
  onOpenDocument: (doc: DocumentRef) => void;
  /** Controls for the header's title row (a merge control). */
  headerActions?: ReactNode;
}

const CHECK_TONES: Readonly<Record<CheckState, StatusTone>> = {
  passing: 'green',
  failing: 'red',
  pending: 'orange',
  skipped: 'idle',
};

const REVIEW_LABELS: Readonly<Record<PullRequestReviewState, [string, StatusTone]>> = {
  approved: ['Approved', 'green'],
  changes_requested: ['Changes requested', 'red'],
  commented: ['Commented', 'idle'],
  dismissed: ['Dismissed', 'idle'],
  pending: ['Pending', 'orange'],
};

const FILE_MARKS: Readonly<Record<PullRequestFile['status'], [string, string]>> = {
  added: ['A', 'text-green'],
  modified: ['M', 'text-orange'],
  removed: ['D', 'text-red'],
  renamed: ['R', 'text-blue'],
};

type Section = 'summary' | 'commits' | 'files';

/**
 * One block of the side column: a label, then its rows or a quiet line.
 *
 * @param props - Title and content.
 * @returns The block.
 */
function SideBlock({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="flex min-w-0 flex-col gap-1.5 border-t border-line py-3 first:border-t-0 first:pt-0">
      <h3 className="m-0 text-secondary font-normal text-ink-3">{title}</h3>
      {children}
    </section>
  );
}

/** Quiet text of an empty block. */
const QUIET = 'm-0 text-secondary text-ink-4';

/**
 * Checks, reviews and the linked issue, beside the sections (below them when
 * the pane is narrow).
 *
 * @param props - The pull request, the session and the document opener.
 * @returns The column.
 */
function SideColumn({
  pr,
  sessionId,
  onOpenDocument,
}: {
  pr: PullRequestDetail;
  sessionId: string;
  onOpenDocument: (doc: DocumentRef) => void;
}) {
  const issue = useQuery(sessionIssueQuery(sessionId));
  return (
    <aside
      aria-label="Pull request status"
      className="flex min-w-0 flex-col @3xl:sticky @3xl:top-0 @3xl:w-[252px] @3xl:flex-none @3xl:self-start @3xl:pt-1"
    >
      <SideBlock title="Checks">
        {pr.checks.items.length === 0 ? (
          <p className={QUIET}>No checks reported</p>
        ) : (
          <ul className="m-0 flex list-none flex-col gap-1 p-0">
            {pr.checks.items.map((check) => (
              <li key={check.name} className="flex min-w-0 items-center gap-2 text-secondary">
                <span
                  aria-hidden="true"
                  className={cx(
                    'size-2 flex-none rounded-full bg-current',
                    TONE_TEXT_CLASS[CHECK_TONES[check.state]],
                  )}
                />
                {check.url === null ? (
                  <span className="clip min-w-0 text-ink-2">{check.name}</span>
                ) : (
                  <a
                    href={check.url}
                    target="_blank"
                    rel="noreferrer"
                    className="clip min-w-0 text-ink-2"
                  >
                    {check.name}
                  </a>
                )}
                <span className="ml-auto flex-none text-meta text-ink-3">{check.state}</span>
              </li>
            ))}
          </ul>
        )}
      </SideBlock>
      <SideBlock title="Reviews">
        {pr.reviews.items.length === 0 ? (
          <p className={QUIET}>No reviews yet</p>
        ) : (
          <ul className="m-0 flex list-none flex-col gap-1 p-0">
            {pr.reviews.items.map((review) => {
              const [label, tone] = REVIEW_LABELS[review.state];
              return (
                <li key={review.id} className="flex min-w-0 items-center gap-2 text-secondary">
                  <span className="clip min-w-0 text-ink-2">
                    {review.author ??
                      (review.source === 'built_in' ? 'Built-in review' : 'Someone')}
                  </span>
                  <span className={cx('ml-auto flex-none text-meta', TONE_TEXT_CLASS[tone])}>
                    {label}
                  </span>
                </li>
              );
            })}
          </ul>
        )}
      </SideBlock>
      <SideBlock title="Linked issue">
        {issue.data != null ? (
          <button
            type="button"
            onClick={() => {
              onOpenDocument({ kind: 'issue', ref: issueRefOf(issue.data?.key ?? '') });
            }}
            className="hov -mx-1.5 flex min-h-8 min-w-0 items-center gap-2 rounded-control border-0 bg-transparent px-1.5 text-left text-secondary text-ink-2 hover:text-ink mobile:min-h-10"
          >
            <IssueGlyph size={12} className="text-ink-3" />
            <span className="flex-none font-medium">{issue.data.key}</span>
            <span className="clip min-w-0">{issue.data.title}</span>
          </button>
        ) : issue.isPending ? (
          <p className={QUIET}>Loading…</p>
        ) : issue.isError ? (
          <p className={QUIET}>Could not read the issue</p>
        ) : (
          <p className={QUIET}>None</p>
        )}
      </SideBlock>
    </aside>
  );
}

/**
 * The changed files, each opening its diff in the Files panel's review in
 * the pull request's comparison (its base and head commits), with the git
 * host's file list for when the workspace cannot compare them (commits not
 * fetched, a workspace that is not running).
 *
 * @param props - Session id, the pull request and its files.
 * @returns The list.
 */
function ChangedFiles({
  sessionId,
  pr,
  files,
  truncated,
  canReview,
}: {
  sessionId: string;
  pr: PullRequestDetail;
  files: readonly PullRequestFile[];
  truncated: boolean;
  canReview: boolean;
}) {
  const [, view] = useFilesView(sessionId);
  const { panelInline, setPanelOpen, setPanelTab, setSheetOpen } = useShellLayout();
  if (files.length === 0) return <p className={QUIET}>No files changed.</p>;
  const comparison = { scope: 'range', from: pr.base.sha, to: pr.head.sha } as const;
  const FileRow = canReview ? 'button' : 'div';
  return (
    <>
      <p className="m-0 mb-2 flex flex-wrap items-baseline gap-x-2 text-secondary text-ink-3">
        {canReview && (
          <span>
            Diffs open in the workspace review,{' '}
            <span className="mono text-mono">
              {pr.base.sha.slice(0, 7)}..{pr.head.sha.slice(0, 7)}
            </span>
            .
          </span>
        )}
        <a
          href={`${pr.url}/${pr.host === 'gitlab' ? 'diffs' : 'files'}`}
          target="_blank"
          rel="noreferrer"
          className="inline-flex items-center gap-1 text-ink-2"
        >
          View the files on {pr.host === 'gitlab' ? 'GitLab' : 'GitHub'}
          <Icon name="external" size={12} />
        </a>
      </p>
      {truncated && (
        <p className="m-0 mb-2 text-secondary text-ink-3">
          Showing the first <span className="num">{files.length}</span> files.
        </p>
      )}
      <ul className="m-0 list-none rounded-card border border-line p-0">
        {files.map((file) => {
          const [letter, tone] = FILE_MARKS[file.status];
          return (
            <li key={file.path} className="border-t border-line first:border-t-0">
              <FileRow
                title={
                  file.previousPath === null ? file.path : `${file.previousPath} → ${file.path}`
                }
                {...(canReview
                  ? {
                      type: 'button',
                      'aria-label': `Diff for ${file.path}`,
                      onClick: () => {
                        view.openInReview(file.path, comparison);
                        setPanelTab(FILES_TAB_ID);
                        if (panelInline) setPanelOpen(true);
                        else setSheetOpen(true);
                      },
                    }
                  : {})}
                className={cx(
                  'flex min-h-9 w-full min-w-0 items-center gap-2 border-0 bg-transparent px-3 text-left mobile:min-h-11',
                  canReview && 'hov',
                )}
              >
                <span className={cx('mono flex-none text-meta font-medium', tone)}>{letter}</span>
                <span className="mono clip min-w-0 flex-1 text-mono text-ink-2">{file.path}</span>
                {file.additions !== null && file.additions > 0 && (
                  <span className="num flex-none text-meta text-green">+{file.additions}</span>
                )}
                {file.deletions !== null && file.deletions > 0 && (
                  <span className="num flex-none text-meta text-red">−{file.deletions}</span>
                )}
              </FileRow>
            </li>
          );
        })}
      </ul>
    </>
  );
}

/**
 * Stands in for the changed files when the git host connection cannot list
 * them: the session's workspace diff in the Files panel is the closest view.
 *
 * @param props - Session id.
 * @returns The note and its button.
 */
function WorkspaceChangesNote({ sessionId }: { sessionId: string }) {
  const [, view] = useFilesView(sessionId);
  const { panelInline, setPanelOpen, setPanelTab, setSheetOpen } = useShellLayout();
  return (
    <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
      <p className="m-0 text-secondary text-ink-3">
        The git host connection cannot list this pull request's files. The workspace changes show
        the session's diff instead.
      </p>
      <button
        type="button"
        onClick={() => {
          view.setMode('changes');
          setPanelTab(FILES_TAB_ID);
          if (panelInline) setPanelOpen(true);
          else setSheetOpen(true);
        }}
        className="border-0 bg-transparent p-0 text-secondary text-ink-2 underline underline-offset-[3px] hover:text-ink mobile:py-3"
      >
        Show the workspace changes
      </button>
    </div>
  );
}

/**
 * The session's pull request in the center pane (agent-orchestrator's PR
 * tab): the header, then Summary (the description), Commits and Files
 * (each opening its diff), with checks, reviews and the linked issue in a
 * side column. The stored detail draws at once; the description and the
 * files come from the git host and have their own loading and error states.
 *
 * @param props - See {@link PullRequestDocumentViewProps}.
 * @returns The view.
 */
export function PullRequestDocumentView({
  sessionId,
  session,
  number,
  onOpenDocument,
  headerActions,
}: PullRequestDocumentViewProps) {
  const lookup = usePullRequest(sessionId);
  const tracked = lookup.data?.kind === 'found' ? lookup.data.pullRequest : null;
  const own = tracked?.number === number;
  const document = useQuery({
    ...pullRequestDocumentQuery(sessionId, own ? undefined : number),
    enabled: !lookup.isPending,
  });
  const pr = own ? tracked : document.data?.detail;
  const [section, setSection] = useState<Section>('summary');

  if (pr == null) {
    let message: ReactNode;
    const notFound = document.error instanceof ApiRequestError && document.error.status === 404;
    if (document.isPending) {
      message = <PanelMessage busy title="Loading the pull request…" />;
    } else if (document.isError && !notFound) {
      message = (
        <PanelMessage
          alert
          icon="file"
          title="Could not load the pull request"
          description={errorMessage(document.error)}
          onRetry={() => void document.refetch()}
        />
      );
    } else if (tracked !== null) {
      message = (
        <PanelMessage
          icon="file"
          title={`Pull request #${String(number)} is not this session's`}
          description={`This session's pull request is #${String(tracked.number)}.`}
          action={
            <button
              type="button"
              onClick={() => {
                onOpenDocument({ kind: 'pull', number: tracked.number });
              }}
              className="border-0 bg-transparent p-0 text-secondary text-ink-2 underline underline-offset-[3px] hover:text-ink mobile:py-3"
            >
              Open #{tracked.number}
            </button>
          }
        />
      );
    } else {
      message = (
        <PanelMessage
          icon="file"
          title="Pull request not found"
          description="It does not exist in this repository, or the repository is private and not connected: connect it in Settings › Source control."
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

  const files = document.data?.files ?? null;
  const fileCount = files?.length ?? pr.changedFiles;
  const remote = (body: (data: NonNullable<typeof document.data>) => ReactNode) =>
    document.data !== undefined ? (
      body(document.data)
    ) : document.isError ? (
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
        <p role="alert" className="m-0 text-secondary text-red">
          {errorMessage(document.error)}
        </p>
        <RetryButton pending={document.isFetching} onRetry={document.refetch} />
      </div>
    ) : (
      <p className={QUIET}>Loading from the git host…</p>
    );

  return (
    <div className="@container min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto w-full max-w-[1080px] min-w-0 px-6 pb-10 mobile:px-4">
        <PullRequestHeader
          pr={pr}
          actions={
            own && document.data?.publicRead !== true
              ? (headerActions ??
                (session === undefined ? undefined : (
                  <MergeControl session={session} pullRequest={pr} />
                )))
              : undefined
          }
        />
        {document.data?.publicRead === true && (
          <p role="note" className={`${QUIET} mb-4`}>
            Read from the public repository: no source control connection serves it, so merging,
            reviews and comments are not available here. Connect the repository in Settings › Source
            control to use them.
          </p>
        )}
        <div className="flex min-w-0 flex-col gap-6 @3xl:flex-row-reverse @3xl:items-start">
          {own && <SideColumn pr={pr} sessionId={sessionId} onOpenDocument={onOpenDocument} />}
          <div className="flex min-w-0 flex-1 flex-col gap-4">
            <SegmentedControl
              label="Pull request sections"
              className="self-start mobile:[&_button]:min-h-10"
              value={section}
              options={[
                { value: 'summary', label: 'Summary', panelId: `${sessionId}-pr-summary` },
                {
                  value: 'commits',
                  label: `Commits ${String(pr.commitCount ?? pr.commits.length)}`,
                  panelId: `${sessionId}-pr-commits`,
                },
                {
                  value: 'files',
                  label: fileCount === null ? 'Files' : `Files ${String(fileCount)}`,
                  panelId: `${sessionId}-pr-files`,
                },
              ]}
              onChange={setSection}
            />
            <div role="tabpanel" id={`${sessionId}-pr-${section}`} className="min-w-0">
              {section === 'summary' &&
                remote((data) =>
                  data.body.trim() === '' ? (
                    <p className={QUIET}>No description provided.</p>
                  ) : (
                    <ProviderMarkdown
                      sessionId={sessionId}
                      url={data.url}
                      text={data.body}
                      rendered={data.rendered}
                      readAt={data.readAt}
                      onStale={() => void document.refetch()}
                    />
                  ),
                )}
              {section === 'commits' &&
                (pr.commits.length === 0 ? (
                  <p className={QUIET}>
                    {(pr.commitCount ?? 0) === 0 ? (
                      'No commits.'
                    ) : (
                      <>
                        The commits are not stored yet.{' '}
                        <a href={`${pr.url}/commits`} target="_blank" rel="noreferrer">
                          See them on the git host
                        </a>
                        .
                      </>
                    )}
                  </p>
                ) : (
                  <ol className="m-0 list-none rounded-card border border-line p-0">
                    {pr.commits.map((commit) => (
                      <li
                        key={commit.sha}
                        className="flex min-h-10 min-w-0 items-center gap-3 border-t border-line px-3 py-1.5 first:border-t-0"
                      >
                        <Icon name="commit" size={14} className="flex-none text-ink-3" />
                        <span className="clip min-w-0 flex-1 text-secondary text-ink">
                          {commit.subject === '' ? '(no message)' : commit.subject}
                        </span>
                        {commit.authoredAt !== null && (
                          <span
                            className="flex-none text-meta text-ink-3"
                            title={commit.authoredAt}
                          >
                            {formatRelativeTime(commit.authoredAt)}
                          </span>
                        )}
                        {commit.url === null ? (
                          <span className="mono flex-none text-mono text-ink-3">
                            {commit.sha.slice(0, 7)}
                          </span>
                        ) : (
                          <a
                            href={commit.url}
                            target="_blank"
                            rel="noreferrer"
                            className="mono flex-none text-mono text-ink-3"
                          >
                            {commit.sha.slice(0, 7)}
                          </a>
                        )}
                      </li>
                    ))}
                  </ol>
                ))}
              {section === 'files' &&
                remote((data) =>
                  data.files === null ? (
                    own ? (
                      <WorkspaceChangesNote sessionId={sessionId} />
                    ) : (
                      <p className={QUIET}>The git host did not provide a file list.</p>
                    )
                  ) : (
                    <ChangedFiles
                      sessionId={sessionId}
                      pr={pr}
                      files={data.files}
                      truncated={data.filesTruncated}
                      canReview={own}
                    />
                  ),
                )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
