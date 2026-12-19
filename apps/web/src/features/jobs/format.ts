import type { AgentJob, AgentJobGroup } from '@app/protocol';
import { formatDuration } from '../../lib/format';

/** Labels of the groups, in display order. */
export const GROUP_LABELS: Record<AgentJobGroup, string> = {
  running: 'Running',
  waiting: 'Waiting for a human',
  queued: 'Queued',
  scheduled: 'Automations',
  review: 'Reviews',
};

/** Short labels of the stat cards. */
export const GROUP_SHORT_LABELS: Record<AgentJobGroup, string> = {
  running: 'Running',
  waiting: 'Waiting',
  queued: 'Queued',
  scheduled: 'Automations',
  review: 'Reviews',
};

/**
 * Says how long a job has been in its state, or when it is due.
 * @param job - The row.
 * @param now - Current time in milliseconds.
 * @returns "12m", "2h 5m", or "in 14m" for a run not due yet.
 */
export function jobTiming(job: Pick<AgentJob, 'since'>, now: number): string {
  const delta = Date.parse(job.since) - now;
  return delta > 0 ? `in ${formatDuration(delta)}` : formatDuration(-delta);
}

/**
 * What the row is waiting for or doing, when the server gave no detail.
 * @param job - The row.
 * @returns The line under the title.
 */
export function jobDetail(job: AgentJob): string | null {
  if (job.detail !== null) return job.detail;
  switch (job.kind) {
    case 'turn':
      return 'Working';
    case 'input':
      return 'Waiting for an answer';
    case 'permission':
      return 'Waiting for a permission answer';
    case 'automation_next':
      return 'Next scheduled run';
    case 'merge':
      return 'Waiting for a merge decision';
    default:
      return null;
  }
}

/** Filters chosen on the page; empty values mean "all". */
export interface JobFilters {
  group: AgentJobGroup | '';
  project: string;
  person: string;
  driver: string;
  search: string;
}

/** No filter applied. */
export const NO_FILTERS: JobFilters = {
  group: '',
  project: '',
  person: '',
  driver: '',
  search: '',
};

/**
 * Applies the page filters and the search text (title, detail, project, person).
 * @param jobs - Rows from the server.
 * @param filters - Chosen filters.
 * @returns The rows that match.
 */
export function filterJobs(jobs: readonly AgentJob[], filters: JobFilters): AgentJob[] {
  const words = filters.search.toLowerCase().split(/\s+/).filter(Boolean);
  return jobs.filter((job) => {
    if (filters.group !== '' && job.group !== filters.group) return false;
    if (filters.project !== '' && (job.projectId ?? 'none') !== filters.project) return false;
    if (filters.person !== '' && job.personId !== filters.person) return false;
    if (filters.driver !== '' && job.driver !== filters.driver) return false;
    if (words.length === 0) return true;
    const text = [job.title, job.detail, job.projectName, job.personName]
      .filter((part) => part !== null)
      .join(' ')
      .toLowerCase();
    return words.every((word) => text.includes(word));
  });
}
