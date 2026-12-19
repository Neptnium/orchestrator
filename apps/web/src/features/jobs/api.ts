import {
  agentJobsPath,
  agentJobsSummaryPath,
  AgentJobsSchema,
  AgentJobsSummarySchema,
  type AgentJobs,
  type AgentJobsSummary,
} from '@app/protocol';
import { queryOptions, useQuery } from '@tanstack/react-query';
import { apiJson } from '../../lib/http';
import { meQuery } from '../auth/queries';

/** How often the jobs list and the sidebar count refresh while the page is visible. */
export const JOBS_REFRESH_MS = 5000;

/** Query keys of the jobs page. */
export const jobsKeys = {
  all: ['jobs'] as const,
  list: (organizationId: string) => ['jobs', organizationId, 'list'] as const,
  summary: (organizationId: string) => ['jobs', organizationId, 'summary'] as const,
};

/**
 * `GET /api/organizations/:id/jobs`, refreshed every 5 s while the tab is
 * visible (TanStack Query pauses intervals in hidden tabs).
 * @param organizationId - The caller's current organization.
 * @returns Query options for the list.
 */
export function jobsQuery(organizationId: string) {
  return queryOptions({
    queryKey: jobsKeys.list(organizationId),
    queryFn: (): Promise<AgentJobs> =>
      apiJson('GET', agentJobsPath(organizationId), AgentJobsSchema),
    refetchInterval: JOBS_REFRESH_MS,
    refetchIntervalInBackground: false,
  });
}

/**
 * `GET /api/organizations/:id/jobs/summary` for the sidebar count, on the same cadence.
 * @param organizationId - The caller's current organization.
 * @returns Query options for the counts.
 */
export function jobsSummaryQuery(organizationId: string) {
  return queryOptions({
    queryKey: jobsKeys.summary(organizationId),
    queryFn: (): Promise<AgentJobsSummary> =>
      apiJson('GET', agentJobsSummaryPath(organizationId), AgentJobsSummarySchema),
    refetchInterval: JOBS_REFRESH_MS,
    refetchIntervalInBackground: false,
  });
}

/**
 * The organization the jobs belong to: the caller's current one.
 * @returns Its id, null when the account has none, undefined while loading.
 */
export function useJobsOrganization(): string | null | undefined {
  const { data } = useQuery(meQuery());
  if (data === undefined) return undefined;
  return data.currentOrganization?.id ?? null;
}
