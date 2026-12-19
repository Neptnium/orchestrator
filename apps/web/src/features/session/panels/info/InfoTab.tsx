import { isTerminalSessionStatus } from '@app/protocol';
import { useQuery } from '@tanstack/react-query';
import { errorMessage } from '../../../../lib/http';
import { useSessionEvents } from '../../../../lib/session-events-context';
import type { SidePanelTabProps } from '../../../../shell/extensions';
import { useShellLayout } from '../../../../shell/layout';
import { cx } from '../../../../ui/cx';
import { sessionQuery } from '../../queries';
import { ActivitySection } from './ActivitySection';
import { AutomationControls } from './AutomationControls';
import { CommitsRow } from './CommitsRow';
import type { InfoLayout } from './layout';
import { PeopleSection } from './PeopleSection';
import { InstructionsSection } from './InstructionsSection';
import { IssueSection } from './IssueSection';
import { PullRequestSection } from './PullRequestSection';
import { SessionSection } from './SessionSection';
import { AccountFooter, UsageSection } from './UsageMeters';
import { WorkerReportHistory } from './WorkerReport';
import { usePullRequest } from './use-pull-request';
import { useSnapshotsAfterEnd } from './use-snapshots-after-end';

/**
 * The side panel's Info tab (V2WorkerInfo.html, V2MobilePanel.html): the
 * pull request and its commits, the session controls, the activity, then
 * the session's facts with Stop and Delete. The account and its usage are
 * pinned at the bottom of the inline panel; in the sheet they are a "Usage"
 * section after the controls. The tab fills its column and scrolls by
 * itself, so the account stays in view.
 *
 * @param props - Session id.
 * @returns The tab content.
 */
export function InfoTab({ sessionId }: SidePanelTabProps) {
  const { panelInline } = useShellLayout();
  const layout: InfoLayout = panelInline ? 'inline' : 'sheet';
  const { data: session, error } = useQuery(sessionQuery(sessionId));
  const lookup = usePullRequest(sessionId);
  const events = useSessionEvents(sessionId);
  // After the end, the page's stream is closed: the tab follows the snapshots by itself.
  const following = session !== undefined && isTerminalSessionStatus(session.status);
  useSnapshotsAfterEnd(sessionId, session?.lastSeq ?? 0, following);
  const scroll = cx(
    'flex min-h-0 flex-1 flex-col gap-7 overflow-y-auto',
    layout === 'inline' ? 'px-5 pt-[18px] pb-6' : 'px-4 pt-3 pb-6',
  );
  if (session === undefined) {
    return (
      <div className={scroll}>
        {error === null ? (
          <p className="m-0 text-secondary text-ink-3">Loading…</p>
        ) : (
          <p role="alert" className="m-0 text-secondary text-red">
            Could not load this session: {errorMessage(error)}
          </p>
        )}
      </div>
    );
  }
  const detail = lookup.data?.kind === 'found' ? lookup.data.pullRequest : null;
  // Only a project's sessions with a repository open pull requests: a project-less
  // chat shows no pull request, commits or pull request controls.
  const pullRequests = session.projectId !== null && session.repoUrl !== null;
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className={scroll}>
        {pullRequests && (
          <div className="flex flex-col gap-4">
            <PullRequestSection session={session} lookup={lookup} layout={layout} />
            <CommitsRow detail={detail} events={events} />
          </div>
        )}
        <IssueSection session={session} layout={layout} />
        {pullRequests && <AutomationControls session={session} lookup={lookup.data} />}
        {/* The sheet has no room for a pinned footer: usage follows the controls (V2MobilePanel.html). */}
        {layout === 'sheet' && <UsageSection session={session} events={events} />}
        {session.role === 'worker' && <WorkerReportHistory events={events} />}
        <ActivitySection
          session={session}
          events={events}
          pullRequestUrl={detail?.url ?? session.pullRequest?.url ?? null}
        />
        <PeopleSection session={session} />
        <InstructionsSection session={session} />
        <SessionSection session={session} />
      </div>
      {layout === 'inline' && <AccountFooter session={session} events={events} />}
    </div>
  );
}
