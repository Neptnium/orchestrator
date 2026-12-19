import {
  AGENT_DRIVER_LABELS,
  AGENT_JOB_GROUPS,
  type AgentJob,
  type AgentJobGroup,
} from '@app/protocol';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useCallback, useMemo, useState, type ChangeEvent } from 'react';
import { errorMessage } from '../../lib/http';
import { ContentPanel } from '../../shell/ContentPanel';
import { useShellLayout } from '../../shell/layout';
import { TopBar } from '../../shell/TopBar';
import { AgentBadge } from '../../ui/AgentBadge';
import { Button } from '../../ui/Button';
import { cx } from '../../ui/cx';
import { Icon } from '../../ui/Icon';
import { SearchField } from '../../ui/SearchField';
import { Spinner } from '../../ui/Spinner';
import { updateAutomation } from '../automations/api';
import { cancelTurn } from '../session/api';
import { cancelQueuedPrompt } from '../session/composer/api';
import { jobsKeys, jobsQuery, useJobsOrganization } from './api';
import {
  filterJobs,
  GROUP_LABELS,
  GROUP_SHORT_LABELS,
  jobDetail,
  jobTiming,
  NO_FILTERS,
  type JobFilters,
} from './format';
import { WindowedList } from './WindowedList';

type Entry =
  { type: 'header'; group: AgentJobGroup; count: number } | { type: 'job'; job: AgentJob };

const SELECT_CLASSES =
  'h-control min-w-0 rounded-control border border-input-stroke bg-field px-2.5 text-ui text-ink mobile:h-10';

/**
 * The jobs page: everything the organization's agents are doing now, as far
 * as the caller can read it. Refreshes every 5 s while visible.
 * @returns The page.
 */
export function JobsPage() {
  const organizationId = useJobsOrganization();
  return (
    <>
      <TopBar page={{ kind: 'page' }}>
        <h1 className="text-[18px] font-semibold">Jobs</h1>
      </TopBar>
      <ContentPanel className="flex-col">
        {organizationId === undefined && <Loading />}
        {organizationId === null && (
          <p className="m-0 px-6 py-5 text-secondary text-ink-3">
            Jobs are listed per organization. Join an organization to see its agents at work.
          </p>
        )}
        {typeof organizationId === 'string' && <JobsBoard organizationId={organizationId} />}
      </ContentPanel>
    </>
  );
}

function Loading() {
  return (
    <p role="status" className="m-0 flex items-center gap-2 px-6 py-5 text-secondary text-ink-3">
      <Spinner /> Loading jobs…
    </p>
  );
}

/**
 * Stat cards, filters and the grouped list of one organization's jobs.
 * @param props - Organization.
 * @returns The board.
 */
export function JobsBoard({ organizationId }: { organizationId: string }) {
  const query = useQuery(jobsQuery(organizationId));
  const [filters, setFilters] = useState<JobFilters>(NO_FILTERS);
  const [actionError, setActionError] = useState<string | null>(null);
  const { isMobile } = useShellLayout();
  const jobs = useMemo(() => query.data?.jobs ?? [], [query.data]);
  const counts = useMemo(() => {
    const result = Object.fromEntries(AGENT_JOB_GROUPS.map((group) => [group, 0])) as Record<
      AgentJobGroup,
      number
    >;
    for (const job of jobs) result[job.group] += 1;
    return result;
  }, [jobs]);
  const options = useMemo(() => filterOptions(jobs), [jobs]);
  const visible = useMemo(() => filterJobs(jobs, filters), [jobs, filters]);
  const entries = useMemo(() => {
    const result: Entry[] = [];
    for (const group of AGENT_JOB_GROUPS) {
      const rows = visible.filter((job) => job.group === group);
      if (rows.length === 0) continue;
      result.push({ type: 'header', group, count: rows.length });
      for (const job of rows) result.push({ type: 'job', job });
    }
    return result;
  }, [visible]);
  // Times are relative to the last refresh (every 5 s), not to each render.
  const now = query.dataUpdatedAt;
  const rowHeight = isMobile ? 84 : 60;
  const heightOf = useCallback(
    (entry: Entry) => (entry.type === 'header' ? 40 : rowHeight),
    [rowHeight],
  );
  const filtered = Object.values(filters).some((value) => value !== '');
  const set =
    (key: keyof JobFilters) => (event: ChangeEvent<HTMLInputElement | HTMLSelectElement>) => {
      const value = event.target.value;
      setFilters((current) => ({ ...current, [key]: value }));
    };

  if (query.data === undefined) {
    return query.isError ? (
      <div className="flex flex-col items-start gap-3 px-6 py-5">
        <p role="alert" className="m-0 text-secondary text-red">
          {errorMessage(query.error)}
        </p>
        <Button touchTarget onClick={() => void query.refetch()}>
          Retry
        </Button>
      </div>
    ) : (
      <Loading />
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex flex-col gap-4 border-b border-line px-6 pt-5 pb-4 mobile:px-4">
        <p className="m-0 text-secondary text-ink-3">
          What your organization’s agents are doing now, among the sessions and projects you can
          read.
        </p>
        <div
          role="group"
          aria-label="Job groups"
          className="grid grid-cols-5 gap-3 mobile:-mx-4 mobile:flex mobile:gap-2 mobile:overflow-x-auto mobile:px-4"
        >
          {AGENT_JOB_GROUPS.map((group) => {
            const selected = filters.group === group;
            return (
              <button
                key={group}
                type="button"
                aria-pressed={selected}
                onClick={() => {
                  setFilters((current) => ({ ...current, group: selected ? '' : group }));
                }}
                className={cx(
                  'hov flex min-w-0 flex-col items-start gap-1 rounded-card border px-4 py-3 text-left mobile:min-h-10 mobile:flex-none mobile:flex-row mobile:items-center mobile:gap-2 mobile:px-3 mobile:py-1.5',
                  selected ? 'border-accent bg-selected' : 'border-line bg-surface',
                )}
              >
                <span className="clip w-full text-secondary text-ink-3 mobile:w-auto">
                  {GROUP_SHORT_LABELS[group]}
                </span>
                <span className="num text-[24px]/8 font-semibold text-ink mobile:text-ui mobile:font-semibold">
                  {counts[group]}
                </span>
              </button>
            );
          })}
        </div>
        <div className="flex flex-wrap items-center gap-2 mobile:grid mobile:grid-cols-3">
          <SearchField
            label="Search jobs"
            placeholder="Search jobs"
            value={filters.search}
            onChange={set('search')}
            className="mobile:col-span-3 mobile:h-10 mobile:w-full"
          />
          <select
            aria-label="Project"
            value={filters.project}
            onChange={set('project')}
            className={SELECT_CLASSES}
          >
            <option value="">All projects</option>
            {options.projects.map(([id, name]) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </select>
          <select
            aria-label="Person"
            value={filters.person}
            onChange={set('person')}
            className={SELECT_CLASSES}
          >
            <option value="">Everyone</option>
            {options.people.map(([id, name]) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </select>
          <select
            aria-label="Agent"
            value={filters.driver}
            onChange={set('driver')}
            className={SELECT_CLASSES}
          >
            <option value="">All agents</option>
            {options.drivers.map((driver) => (
              <option key={driver} value={driver}>
                {AGENT_DRIVER_LABELS[driver]}
              </option>
            ))}
          </select>
          {filtered && (
            <Button
              variant="ghost"
              touchTarget
              onClick={() => {
                setFilters(NO_FILTERS);
              }}
            >
              Clear filters
            </Button>
          )}
        </div>
        {actionError !== null && (
          <p role="alert" className="m-0 text-secondary text-red">
            {actionError}
          </p>
        )}
        {query.data.truncated.length > 0 && (
          <p className="m-0 text-secondary text-ink-3">
            Showing the newest {query.data.truncated.map((group) => GROUP_LABELS[group]).join(', ')}{' '}
            jobs only.
          </p>
        )}
      </div>
      {entries.length === 0 ? (
        <div className="flex flex-col items-start gap-3 px-6 py-6 mobile:px-4">
          <p className="m-0 text-ui text-ink-2">
            {jobs.length === 0 ? 'No agent is working right now.' : 'No job matches these filters.'}
          </p>
          {jobs.length === 0 && (
            <p className="m-0 text-secondary text-ink-3">
              Running turns, questions waiting for an answer, queued prompts, automations due in the
              next hour and reviews appear here.
            </p>
          )}
        </div>
      ) : (
        <WindowedList
          label="Jobs"
          items={entries}
          keyOf={(entry) => (entry.type === 'header' ? `group:${entry.group}` : entry.job.id)}
          heightOf={heightOf}
          render={(entry) =>
            entry.type === 'header' ? (
              <h2 className="m-0 flex h-full items-end gap-2 px-6 pb-2 text-secondary font-medium text-ink-2 mobile:px-4">
                {GROUP_LABELS[entry.group]}
                <span className="num text-ink-3">{entry.count}</span>
              </h2>
            ) : (
              <JobRow
                job={entry.job}
                now={now}
                organizationId={organizationId}
                onError={setActionError}
              />
            )
          }
        />
      )}
    </div>
  );
}

function filterOptions(jobs: readonly AgentJob[]) {
  const projects = new Map<string, string>();
  const people = new Map<string, string>();
  const drivers = new Set<NonNullable<AgentJob['driver']>>();
  for (const job of jobs) {
    projects.set(job.projectId ?? 'none', job.projectName ?? 'No project');
    if (job.personId !== null) people.set(job.personId, job.personName ?? 'Someone');
    if (job.driver !== null) drivers.add(job.driver);
  }
  const byName = (a: [string, string], b: [string, string]) => a[1].localeCompare(b[1]);
  return {
    projects: [...projects].sort(byName),
    people: [...people].sort(byName),
    drivers: [...drivers].sort(),
  };
}

const KIND_ICONS = {
  merge: 'pull-request',
  automation_next: 'automations',
  automation_run: 'automations',
  review: 'review',
} as const;

/**
 * One job: agent, title and detail, project and person, time, and the
 * actions the caller may take (each calls an existing route).
 * @param props - The job, the clock, the organization and an error sink.
 * @returns The row.
 */
export function JobRow({
  job,
  now,
  organizationId,
  onError,
}: {
  job: AgentJob;
  now: number;
  organizationId: string;
  onError: (message: string | null) => void;
}) {
  const client = useQueryClient();
  const action = useMutation({
    mutationFn: (kind: 'stop' | 'cancel' | 'pause'): Promise<unknown> => {
      if (kind === 'stop' && job.sessionId !== null) return cancelTurn(job.sessionId);
      if (kind === 'cancel' && job.sessionId !== null && job.commandId !== null)
        return cancelQueuedPrompt(job.sessionId, job.commandId);
      if (kind === 'pause' && job.automationId !== null)
        return updateAutomation(job.automationId, { enabled: false });
      return Promise.reject(new Error('This job has nothing to act on.'));
    },
    onMutate: () => {
      onError(null);
    },
    onError: (error) => {
      onError(errorMessage(error));
    },
    onSettled: () => {
      void client.invalidateQueries({ queryKey: jobsKeys.list(organizationId) });
      void client.invalidateQueries({ queryKey: jobsKeys.summary(organizationId) });
    },
  });
  const detail = jobDetail(job);
  const agent = job.sessionRole === 'orchestrator' ? 'orchestrator' : job.driver;
  const kindIcon = job.kind in KIND_ICONS ? KIND_ICONS[job.kind as keyof typeof KIND_ICONS] : null;
  const meta = [job.projectName ?? (job.sessionId === null ? null : 'No project'), job.personName]
    .filter((part) => part !== null)
    .join(' · ');
  // A merge request opens the session's pull request view, where Approve and Decline live.
  const pull =
    job.kind === 'merge' && job.sessionId !== null && job.pullRequestNumber !== null
      ? { sessionId: job.sessionId, number: String(job.pullRequestNumber) }
      : null;
  const title =
    pull !== null ? (
      <Link
        to="/sessions/$sessionId/pull/$number"
        params={pull}
        className="clip min-w-0 text-ui font-medium text-ink hover:underline"
      >
        {job.title}
      </Link>
    ) : job.sessionId !== null ? (
      <Link
        to="/sessions/$sessionId"
        params={{ sessionId: job.sessionId }}
        className="clip min-w-0 text-ui font-medium text-ink hover:underline"
      >
        {job.title}
      </Link>
    ) : (
      <Link to="/automations" className="clip min-w-0 text-ui font-medium text-ink hover:underline">
        {job.title}
      </Link>
    );
  const buttons = [
    job.actions.stopTurn && { kind: 'stop' as const, label: 'Stop', name: 'Stop the turn' },
    job.actions.cancelPrompt && {
      kind: 'cancel' as const,
      label: 'Cancel',
      name: 'Cancel the queued prompt',
    },
    job.actions.pauseAutomation && {
      kind: 'pause' as const,
      label: 'Pause',
      name: 'Pause the automation',
    },
  ].filter((button) => button !== false);
  return (
    <div className="hov grid h-full grid-cols-[18px_minmax(0,1fr)_minmax(0,220px)_72px_88px] items-center gap-x-3 border-b border-line px-6 mobile:grid-cols-[18px_minmax(0,1fr)_auto] mobile:grid-rows-[auto_auto] mobile:content-center mobile:gap-y-1 mobile:px-4">
      <span className="flex items-center justify-center text-ink-3 mobile:row-span-2 mobile:self-start mobile:pt-0.5">
        {agent !== null ? (
          <AgentBadge agent={agent} size={18} />
        ) : (
          <Icon name={kindIcon ?? 'terminal'} size={16} />
        )}
      </span>
      <div className="flex min-w-0 flex-col">
        {title}
        {detail !== null && <span className="clip text-secondary text-ink-3">{detail}</span>}
      </div>
      <span className="clip text-secondary text-ink-3 mobile:col-start-2 mobile:row-start-2">
        {meta}
      </span>
      <span
        className="num text-right text-secondary text-ink-2 mobile:col-start-3 mobile:row-start-1"
        title={job.since}
      >
        {jobTiming(job, now)}
      </span>
      <div className="flex justify-end gap-1 mobile:col-start-3 mobile:row-start-2">
        {pull !== null && (
          <Link
            to="/sessions/$sessionId/pull/$number"
            params={pull}
            aria-label={`Open the pull request: ${job.title}`}
            className="hov inline-flex h-control-sm flex-none items-center justify-center rounded-control px-2.5 text-label whitespace-nowrap text-ink-2 mobile:min-h-10 mobile:min-w-10"
          >
            Open
          </Link>
        )}
        {buttons.map((button) => (
          <Button
            key={button.kind}
            size="sm"
            variant="ghost"
            touchTarget
            aria-label={`${button.name}: ${job.title}`}
            disabled={action.isPending}
            onClick={() => {
              action.mutate(button.kind);
            }}
          >
            {button.label}
          </Button>
        ))}
      </div>
    </div>
  );
}
