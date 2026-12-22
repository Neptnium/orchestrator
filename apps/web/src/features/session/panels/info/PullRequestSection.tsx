import { useCurrentOrganization } from '../../../organizations/access';
import { MergeControl } from '../../merge/MergeControl';
import {
  toSessionPullRequest,
  type PullRequestDetail,
  type SessionDetail,
  type SessionPullRequest,
} from '@app/protocol';
import { errorMessage } from '../../../../lib/http';
import { useNow } from '../../../../lib/use-now';
import { useShellExtensions } from '../../../../shell/extensions';
import { useShellLayout } from '../../../../shell/layout';
import { SIDE_PANEL_ID } from '../../../../shell/SidePanel';
import { cx } from '../../../../ui/cx';
import { Icon } from '../../../../ui/Icon';
import { Pill } from '../../../../ui/Pill';
import { Spinner } from '../../../../ui/Spinner';
import { TONE_BG_CLASS, TONE_TEXT_CLASS } from '../../../../ui/tone';
import { useDocumentNavigation } from '../../documents/open-documents';
import type { PullRequestLookup } from './api';
import { counted } from './format';
import type { InfoLayout } from './layout';
import { PanelSection } from './PanelSection';
import { PULL_REQUEST_STATE_LOOK } from '../../../../ui/document-state';
import { pullRequestStatusRows, type StatusRow } from './pull-request-view';

/** Id of the Review tab, which "View review details" opens when it is registered. */
const REVIEW_TAB_ID = 'review';

/** Classes of a muted one-line message of the section (empty, loading, error). */
const QUIET = 'm-0 text-secondary text-ink-3';

/**
 * The session's branch and the base it goes to ("ao/speed-trap/root → main").
 *
 * @param props - Branch and base (unknown before a pull request says it).
 * @returns The line.
 */
function BranchLine({ branch, base }: { branch: string; base: string | null }) {
  return (
    <div className="flex min-w-0 items-center gap-2 text-secondary leading-5 text-ink-2">
      <Icon name="branch" size={14} className="flex-none text-ink-3" />
      <span className="mono clip" title={base === null ? branch : `${branch} → ${base}`}>
        {branch}
        {base !== null && <span className="text-ink-3"> → {base}</span>}
      </span>
    </div>
  );
}

/**
 * Gives focus to the control of the side panel tab just shown (its pressed
 * top-bar switch, or its tab in the sheet) once it is drawn, since the
 * button that switched tabs goes away with the Info tab.
 */
function focusShownTab(): void {
  requestAnimationFrame(() => {
    document
      .querySelector<HTMLElement>(
        `[aria-controls="${SIDE_PANEL_ID}"][aria-pressed="true"], [role="dialog"] [role="tab"][aria-selected="true"]`,
      )
      ?.focus();
  });
}

/**
 * "View review details": opens the Review tab of the side panel, when one is
 * registered; nothing otherwise.
 *
 * @returns The link-styled button, or nothing.
 */
function ReviewDetailsLink() {
  const { sidePanelTabs } = useShellExtensions();
  const { setPanelTab } = useShellLayout();
  if (!sidePanelTabs.some((tab) => tab.id === REVIEW_TAB_ID)) return null;
  return (
    <button
      type="button"
      onClick={() => {
        setPanelTab(REVIEW_TAB_ID);
        focusShownTab();
      }}
      className="inline border-0 bg-transparent p-0 text-left whitespace-nowrap text-ink-2 underline decoration-ink-2/45 underline-offset-[3px] hover:text-ink mobile:py-3"
    >
      View review details <span aria-hidden="true">↗</span>
    </button>
  );
}

/**
 * One status row of the card: dot (spinner while something runs), coloured
 * label (a link to the check when known), explanation.
 *
 * @param props - The row.
 * @returns The row.
 */
function StatusRowView({ row }: { row: StatusRow }) {
  const label = row.hue === 'idle' ? 'text-ink-2' : TONE_TEXT_CLASS[row.hue];
  return (
    <div className="grid grid-cols-[8px_minmax(0,1fr)] items-center gap-x-2.5 gap-y-0.5">
      {row.inProgress ? (
        <Spinner tone={row.hue} size={12} className="justify-self-center" />
      ) : (
        <span aria-hidden="true" className={cx('size-2 rounded-full', TONE_BG_CLASS[row.hue])} />
      )}
      <div className="min-w-0 text-ui font-medium">
        {row.href === null ? (
          <span className={label}>{row.label}</span>
        ) : (
          <a
            href={row.href}
            target="_blank"
            rel="noreferrer"
            className={cx('inline-flex items-center gap-1', label)}
          >
            {row.label}
            <Icon name="external" size={12} />
          </a>
        )}
      </div>
      {row.explanation !== null && (
        <span
          className="col-start-2 line-clamp-2 min-w-0 text-secondary text-ink-3"
          title={row.explanation}
        >
          {row.explanation}
        </span>
      )}
      {row.id === 'review' && (
        <span className="col-start-2 min-w-0 text-secondary empty:hidden">
          <ReviewDetailsLink />
        </span>
      )}
    </div>
  );
}

/** A 1px divider inside the card. */
function Hairline() {
  return <div aria-hidden="true" className="h-px bg-line" />;
}

/** Props of {@link PullRequestCard}. */
interface PullRequestCardProps {
  /** The board inputs, from the full DTO or the session's summary. */
  pr: SessionPullRequest;
  /** The full DTO, when the server has it. */
  detail: PullRequestDetail | null;
  /** The session's branch, already written above the card when inline. */
  branch: string | null;
  /** Where the panel is drawn. */
  layout: InfoLayout;
  /** Session id, for the link to the pull request's view. */
  sessionId: string;
}

/**
 * The pull request card (SPEC.md "Side panel sections"): title, number and
 * state, head → base, author, files and lines, then the status rows.
 *
 * @param props - See {@link PullRequestCardProps}.
 * @returns The card.
 */
function PullRequestCard({ pr, detail, branch, layout, sessionId }: PullRequestCardProps) {
  const now = useNow(60_000);
  const documents = useDocumentNavigation(sessionId);
  const { setSheetOpen } = useShellLayout();
  const openView = () => {
    documents.open({ kind: 'pull', number: pr.number });
    if (layout === 'sheet') setSheetOpen(false);
  };
  const rows = pullRequestStatusRows(pr, detail, now);
  const first = [rows.checks, rows.review].filter((row) => row !== null);
  // The phone sheet (V2MobilePanel.html) has no merge row while it only says "checking".
  const merge = layout === 'sheet' && rows.merge.checking && first.length > 0 ? null : rows.merge;
  // Inline, the branch line above the card already says head → base when they agree.
  const refs =
    detail !== null && (layout === 'sheet' || detail.head.ref !== branch)
      ? { head: detail.head.ref, base: detail.base.ref }
      : null;
  const counts = detail === null ? null : lineCounts(detail);
  return (
    <div className="flex flex-col gap-3 rounded-card border border-line bg-surface p-4">
      <div className="flex flex-col gap-2">
        {detail !== null && (
          <h3 className="m-0 text-[15px]/[22px] font-semibold [overflow-wrap:anywhere] text-ink">
            <button
              type="button"
              onClick={openView}
              title="Open the pull request"
              className="m-0 border-0 bg-transparent p-0 text-left font-[inherit] text-inherit hover:underline hover:underline-offset-[3px] mobile:min-h-10"
            >
              {detail.title}
            </button>
          </h3>
        )}
        <div className="flex items-center gap-2 text-ui">
          <Icon
            name={PULL_REQUEST_STATE_LOOK[pr.state].icon}
            size={14}
            className={cx('flex-none', TONE_TEXT_CLASS[PULL_REQUEST_STATE_LOOK[pr.state].tone])}
          />
          <a
            href={pr.url}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1 font-medium text-ink mobile:min-h-10"
          >
            PR #{pr.number}
            <Icon name="external" size={12} />
          </a>
          <Pill>{PULL_REQUEST_STATE_LOOK[pr.state].label}</Pill>
          <button
            type="button"
            onClick={openView}
            className="hov ml-auto inline-flex h-7 flex-none items-center rounded-control border border-line bg-transparent px-2.5 text-secondary text-ink-2 hover:text-ink mobile:h-10"
          >
            Open
          </button>
        </div>
        {(refs !== null || counts !== null || (detail?.author != null && layout === 'inline')) && (
          <div className="mono flex flex-col gap-0.5 text-mono text-ink-2">
            {refs !== null && (
              <span className="clip" title={`${refs.head} → ${refs.base}`}>
                {refs.head} <span className="text-ink-3">→</span> {refs.base}
              </span>
            )}
            {layout === 'inline' && detail?.author != null && (
              <span className="flex min-w-0 items-center gap-1.5">
                <span
                  aria-hidden="true"
                  className="size-4 flex-none rounded-full bg-control-off text-center font-sans text-[9px]/4 font-semibold text-ink"
                >
                  {detail.author.charAt(0).toLowerCase()}
                </span>
                <span className="clip" title={detail.author}>
                  {detail.author}
                </span>
              </span>
            )}
            {counts}
          </div>
        )}
      </div>
      <Hairline />
      {first.length > 0 && (
        <div className="flex flex-col gap-3">
          {first.map((row) => (
            <StatusRowView key={row.id} row={row} />
          ))}
        </div>
      )}
      {first.length > 0 && merge !== null && <Hairline />}
      {merge !== null && <StatusRowView row={merge} />}
    </div>
  );
}

/**
 * Files and lines of a pull request ("50 files · +862"), the removed lines
 * only when there are some.
 *
 * @param detail - The pull request.
 * @returns The line, or null when the host reported none of them.
 */
function lineCounts(detail: PullRequestDetail) {
  const { changedFiles, additions } = detail;
  const deletions = detail.deletions === 0 ? null : detail.deletions;
  if (changedFiles === null && additions === null && deletions === null) return null;
  const lines = additions !== null || deletions !== null;
  return (
    <span className="num">
      {changedFiles !== null && counted(changedFiles, 'file')}
      {changedFiles !== null && lines && <span className="text-ink-3"> · </span>}
      {additions !== null && (
        <span className="text-green">+{additions.toLocaleString('en-US')}</span>
      )}
      {additions !== null && deletions !== null && ' '}
      {deletions !== null && <span className="text-red">−{deletions.toLocaleString('en-US')}</span>}
    </span>
  );
}

/** Props of {@link PullRequestSection}. */
export interface PullRequestSectionProps {
  /** The session. */
  session: SessionDetail;
  /** The pull request query's state. */
  lookup: {
    data: PullRequestLookup | undefined;
    error: unknown;
    isFetching: boolean;
    refetch: () => unknown;
  };
  /** Where the panel is drawn. */
  layout: InfoLayout;
}

/**
 * The "Pull request" section: the branch line and the pull request card, or
 * what stands in for it (loading, none yet, no git host, an error).
 *
 * @remarks
 * Without the full DTO (a server that does not have the route yet), the
 * card shows what the session's summary carries: number, state and the
 * status rows without their details.
 *
 * @param props - See {@link PullRequestSectionProps}.
 * @returns The section.
 */
export function PullRequestSection({ session, lookup, layout }: PullRequestSectionProps) {
  const organizationAware = useCurrentOrganization() !== undefined;
  const detail = lookup.data?.kind === 'found' ? lookup.data.pullRequest : null;
  // Without a git host the server follows no pull request, whatever an older summary says.
  const pr =
    lookup.data?.kind === 'not_configured'
      ? null
      : detail !== null
        ? toSessionPullRequest(detail)
        : session.pullRequest;
  const branch = session.branch;
  let body;
  if (pr !== null) {
    body = (
      <PullRequestCard
        pr={pr}
        detail={detail}
        branch={branch}
        layout={layout}
        sessionId={session.id}
      />
    );
  } else if (lookup.data === undefined && lookup.error === null) {
    body = <p className={QUIET}>Loading the pull request…</p>;
  } else if (lookup.data === undefined) {
    body = (
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
        <p role="alert" className="m-0 text-secondary text-red">
          Could not load the pull request: {errorMessage(lookup.error)}
        </p>
        <RetryButton pending={lookup.isFetching} onRetry={lookup.refetch} />
      </div>
    );
  } else if (lookup.data.kind === 'not_configured') {
    body = (
      <p className={QUIET}>
        {organizationAware
          ? 'Pull requests are unavailable for this repository. An instance administrator can check its connection and repository access.'
          : 'No git host is configured for this repository, so its pull requests are not followed.'}
      </p>
    );
  } else {
    body = <p className={QUIET}>No pull request yet.</p>;
  }
  return (
    <PanelSection title="Pull request">
      {branch !== null && (layout === 'inline' || pr === null) && (
        <BranchLine branch={branch} base={detail?.base.ref ?? null} />
      )}
      {body}
      {detail !== null && <MergeControl session={session} pullRequest={detail} />}
      {/* The last read failed but something is known (an earlier read, the summary): keep it, say so. */}
      {lookup.error !== null && (lookup.data !== undefined || pr !== null) && (
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
          <p role="alert" className="m-0 text-secondary text-ink-3">
            Showing the last known state: {errorMessage(lookup.error)}
          </p>
          <RetryButton pending={lookup.isFetching} onRetry={lookup.refetch} />
        </div>
      )}
    </PanelSection>
  );
}

/**
 * "Try again" after a failed read.
 *
 * @param props - Whether a retry runs, and the retry.
 * @returns The button.
 */
export function RetryButton({ pending, onRetry }: { pending: boolean; onRetry: () => unknown }) {
  return (
    <button
      type="button"
      disabled={pending}
      onClick={() => {
        void onRetry();
      }}
      className="border-0 bg-transparent p-0 text-secondary text-ink-2 underline decoration-ink-2/45 underline-offset-[3px] hover:text-ink disabled:text-ink-4 mobile:py-3"
    >
      {pending ? 'Trying again…' : 'Try again'}
    </button>
  );
}
