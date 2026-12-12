import { queryOptions } from '@tanstack/react-query';
import { fetchOrchestratorHome, fetchWorkerSession } from './api';

/** Query keys of the orchestrator feature, in one place so cache updates agree. */
export const orchestratorKeys = {
  home: (projectId: string) => ['orchestrator', 'home', projectId] as const,
  worker: (sessionId: string) => ['orchestrator', 'worker', sessionId] as const,
};

/**
 * Query of a project's orchestrator home. The page decides when to refresh
 * it based on the session's stream and the scoped session list.
 *
 * @param projectId - Project id.
 * @returns Query options for `GET /api/projects/:id/orchestrator`.
 */
export function orchestratorHomeQuery(projectId: string) {
  return queryOptions({
    queryKey: orchestratorKeys.home(projectId),
    queryFn: () => fetchOrchestratorHome(projectId),
  });
}

/**
 * Query of a spawned worker the project list does not include: asked once
 * (docs/protocol.md "In the timelines"), so its row shows the state of that
 * moment and is not live. A 404 answers null ("Removed"). Forgotten as soon
 * as no row shows it, so a block shown again asks afresh.
 *
 * @param sessionId - The worker session.
 * @returns Query options for `GET /api/sessions/:id`.
 */
export function missingWorkerQuery(sessionId: string) {
  return queryOptions({
    queryKey: orchestratorKeys.worker(sessionId),
    queryFn: () => fetchWorkerSession(sessionId),
    staleTime: Infinity,
    gcTime: 0,
    refetchOnWindowFocus: false,
  });
}
