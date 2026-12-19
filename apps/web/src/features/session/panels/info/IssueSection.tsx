import type { SessionDetail } from '@app/protocol';
import { useQuery } from '@tanstack/react-query';
import { errorMessage } from '../../../../lib/http';
import { useShellLayout } from '../../../../shell/layout';
import { issueRefOf } from '../../documents/document-ref';
import { IssueGlyph } from '../../documents/DocumentTabs';
import { useDocumentNavigation } from '../../documents/open-documents';
import { sessionIssueQuery } from '../../documents/queries';
import type { InfoLayout } from './layout';
import { PanelSection } from './PanelSection';
import { RetryButton } from './PullRequestSection';

/**
 * The "Issue" section of the Info tab: the issue a project worker was
 * started from, opening in the center pane. Nothing for a session without
 * one (most sessions), nor while it loads.
 *
 * @param props - The session and where the panel is drawn.
 * @returns The section, or nothing.
 */
export function IssueSection({ session, layout }: { session: SessionDetail; layout: InfoLayout }) {
  const query = useQuery(
    sessionIssueQuery(session.id, session.role === 'worker' && session.projectId !== null),
  );
  const documents = useDocumentNavigation(session.id);
  const { setSheetOpen } = useShellLayout();
  const issue = query.data;
  if (issue === null || (issue === undefined && !query.isError)) return null;
  return (
    <PanelSection title="Issue">
      {issue === undefined ? (
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
          <p role="alert" className="m-0 text-secondary text-ink-3">
            Could not read the issue: {errorMessage(query.error)}
          </p>
          <RetryButton pending={query.isFetching} onRetry={query.refetch} />
        </div>
      ) : (
        <button
          type="button"
          onClick={() => {
            documents.open({ kind: 'issue', ref: issueRefOf(issue.key) });
            if (layout === 'sheet') setSheetOpen(false);
          }}
          className="hov -mx-2 flex min-h-9 min-w-0 items-center gap-2 rounded-control border-0 bg-transparent px-2 text-left text-ui text-ink-2 hover:text-ink mobile:min-h-11"
        >
          <IssueGlyph size={14} className="text-ink-3" />
          <span className="flex-none font-medium text-ink">{issue.key}</span>
          <span className="clip min-w-0">{issue.title}</span>
          {issue.status !== null && (
            <span className="ml-auto flex-none text-meta text-ink-3">{issue.status}</span>
          )}
        </button>
      )}
    </PanelSection>
  );
}
