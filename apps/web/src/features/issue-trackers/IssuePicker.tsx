import type { SessionIssueSelection, TrackerIssueSummary } from '@app/protocol';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { errorMessage } from '../../lib/http';
import { Button } from '../../ui/Button';
import { TextField } from '../../ui/TextField';
import { useProjectAccess } from '../projects/queries';
import { issueTrackerQuery, trackerIssuesQuery } from './api';

function IssueSearch({
  projectId,
  trackerId,
  disabled,
  onSelect,
}: {
  projectId: string;
  trackerId: string | undefined;
  disabled: boolean;
  onSelect: (selection: SessionIssueSelection, issue: TrackerIssueSummary) => void;
}) {
  const [input, setInput] = useState('');
  const [term, setTerm] = useState('');
  const search = useRef<HTMLInputElement>(null);
  useEffect(() => {
    search.current?.focus();
  }, []);
  useEffect(() => {
    const timer = setTimeout(() => {
      setTerm(input.trim());
    }, 300);
    return () => {
      clearTimeout(timer);
    };
  }, [input]);
  const results = useQuery(trackerIssuesQuery(projectId, trackerId, term));
  const result = results.data;
  const trackerChanged = trackerId !== undefined && result?.trackerId !== trackerId;
  const searching = input.trim() !== term || results.isPending;
  return (
    <div className="flex flex-col gap-2 rounded-control border border-input-stroke p-2.5">
      <TextField
        ref={search}
        label="Search issues"
        placeholder="Search by key or title"
        type="search"
        autoComplete="off"
        maxLength={120}
        value={input}
        disabled={disabled}
        onChange={(event) => {
          setInput(event.target.value);
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            setTerm(input.trim());
          }
        }}
      />
      {searching ? (
        <p role="status" className="m-0 text-meta text-ink-3">
          Loading issues…
        </p>
      ) : results.isError ? (
        <div className="flex flex-wrap items-center gap-2">
          <p role="alert" className="m-0 text-meta text-red">
            {errorMessage(results.error)}
          </p>
          <Button
            onClick={() => {
              void results.refetch();
            }}
            disabled={disabled}
          >
            Retry
          </Button>
        </div>
      ) : result === undefined || result.issues.length === 0 || trackerChanged ? (
        <p role="status" className="m-0 text-meta text-ink-3">
          {trackerChanged ? 'The tracker changed. Reopen the issue picker.' : 'No issues found.'}
        </p>
      ) : (
        <ul className="m-0 max-h-52 list-none overflow-y-auto p-0" aria-label="Issues">
          {result.issues.map((issue) => (
            <li key={issue.id}>
              <button
                type="button"
                className="hov flex w-full flex-wrap items-baseline gap-x-2 gap-y-0.5 rounded-control px-2 py-1.5 text-left text-secondary"
                aria-label={[issue.key, issue.title, issue.status].filter(Boolean).join(' ')}
                disabled={disabled}
                onClick={() => {
                  onSelect({ trackerId: result.trackerId, issueId: issue.id }, issue);
                }}
              >
                <span className="font-medium text-ink-2">{issue.key}</span>
                <span className="min-w-0 flex-1 wrap-anywhere text-ink">{issue.title}</span>
                {issue.status !== null && (
                  <span className="text-meta text-ink-3">{issue.status}</span>
                )}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/**
 * Shows live project issues in the task composer and returns a server-resolvable selection.
 *
 * @param props - Project, current selection, and selection and removal callbacks.
 * @returns The issue picker for accounts allowed to look up project issues.
 */
export function IssuePicker({
  projectId,
  selected,
  disabled,
  onSelect,
  onClear,
}: {
  projectId: string;
  selected: TrackerIssueSummary | null;
  disabled: boolean;
  onSelect: (selection: SessionIssueSelection, issue: TrackerIssueSummary) => void;
  onClear: () => void;
}) {
  const access = useProjectAccess(projectId);
  const canLookUp = access('project.issues.read') === null;
  const canReadSettings = access('project.integration.read') === null;
  const settings = useQuery({
    ...issueTrackerQuery(projectId),
    enabled: canLookUp && canReadSettings,
  });
  const [open, setOpen] = useState(false);
  const tracker = settings.data?.tracker;
  if (!canLookUp) return null;
  if (selected !== null) {
    return (
      <div className="flex items-center justify-between gap-2">
        <a
          className="min-w-0 wrap-anywhere text-secondary text-ink-2 underline"
          href={selected.url}
          target="_blank"
          rel="noreferrer"
        >
          {selected.key} {selected.title}
        </a>
        <Button touchTarget onClick={onClear} disabled={disabled}>
          Remove issue
        </Button>
      </div>
    );
  }
  if (canReadSettings && tracker == null) return null;
  const trackerId = canReadSettings ? tracker?.id : undefined;
  return (
    <div className="flex flex-col items-start gap-2">
      <Button
        touchTarget
        icon="list"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => {
          if (!open && canReadSettings) void settings.refetch();
          setOpen(!open);
        }}
      >
        {open ? 'Hide issues' : 'Start from issue'}
      </Button>
      {open && (
        <div className="w-full">
          <IssueSearch
            key={trackerId}
            projectId={projectId}
            trackerId={trackerId}
            disabled={disabled}
            onSelect={(selection, issue) => {
              setOpen(false);
              onSelect(selection, issue);
            }}
          />
        </div>
      )}
    </div>
  );
}
