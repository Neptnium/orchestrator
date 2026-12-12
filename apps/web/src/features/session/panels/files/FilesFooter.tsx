import type { WorkspaceGitSummary } from '@app/protocol';
import { useIsFetching, useQuery } from '@tanstack/react-query';
import { cx } from '../../../../ui/cx';
import { Icon } from '../../../../ui/Icon';
import { Spinner } from '../../../../ui/Spinner';
import { TONE_TEXT_CLASS, type StatusTone } from '../../../../ui/tone';
import { workspaceGitQuery, workspaceKeys } from './queries';

/** The change counts the footer shows, in order: letter, hue, label. */
const CHANGE_KINDS: readonly {
  key: keyof WorkspaceGitSummary['changes'];
  letter: string;
  tone: StatusTone;
  label: string;
}[] = [
  { key: 'modified', letter: 'M', tone: 'orange', label: 'modified' },
  { key: 'new', letter: 'U', tone: 'green', label: 'new' },
  { key: 'deleted', letter: 'D', tone: 'red', label: 'deleted' },
  { key: 'conflicted', letter: 'C', tone: 'red', label: 'conflicted' },
];

/**
 * What the footer says about the checked-out state.
 *
 * @param summary - The git summary.
 * @returns The branch, "Detached at 4f1c2ab", or "Not a git repository".
 */
function headLabel(summary: WorkspaceGitSummary): string {
  if (!summary.isRepository) return 'Not a git repository';
  if (summary.branch !== null) return summary.branch;
  if (summary.headCommit !== null) return `Detached at ${summary.headCommit.slice(0, 7)}`;
  return 'No commit yet';
}

/** Props of {@link FilesFooter}. */
export interface FilesFooterProps {
  /** Session id. */
  sessionId: string;
  /** Whether the workspace can be read. */
  readable: boolean;
}

/**
 * Footer of the files panel (V2WorkerFiles.html): the branch in mono, then
 * the changed files by kind ("M 1 modified", "U 1 new"), and a small
 * spinner while the panel reloads something.
 *
 * @param props - Session id and whether the workspace can be read.
 * @returns The footer.
 */
export function FilesFooter({ sessionId, readable }: FilesFooterProps) {
  const { data: summary, error } = useQuery(workspaceGitQuery(sessionId, readable));
  const fetching = useIsFetching({ queryKey: workspaceKeys.all(sessionId) }) > 0;
  const changes =
    summary === undefined ? [] : CHANGE_KINDS.filter(({ key }) => summary.changes[key] > 0);
  return (
    <footer className="flex h-10 flex-none items-center gap-3.5 border-t border-line px-[18px] text-meta text-ink-3">
      <Icon name="branch" size={14} className="flex-none" />
      <span className="mono clip min-w-0 flex-1">
        {summary !== undefined
          ? headLabel(summary)
          : error !== null
            ? 'Git state unavailable'
            : 'Reading git state…'}
      </span>
      {summary?.isRepository === true && changes.length === 0 && (
        <span className="flex-none">No changes</span>
      )}
      {changes.map(({ key, letter, tone, label }) => (
        <span key={key} className="inline-flex flex-none items-center gap-1.5">
          <span aria-hidden="true" className={cx('mono', TONE_TEXT_CLASS[tone])}>
            {letter}
          </span>
          <span className="num">
            {summary?.changes[key]} {label}
          </span>
        </span>
      ))}
      {fetching && <Spinner tone="idle" size={12} label="Refreshing files" className="flex-none" />}
    </footer>
  );
}
