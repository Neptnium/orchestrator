import type { SessionActivity } from '@app/protocol';
import { useQuery } from '@tanstack/react-query';
import { SCOPE_SESSIONS_REFRESH_MS } from '../projects/queries';
import { orchestratorHomeQuery } from './queries';

/**
 * Activities during which the orchestrator's violet dot is shown.
 */
export const ACTIVE_ORCHESTRATOR_ACTIVITIES: readonly SessionActivity[] = [
  'starting',
  'working',
  'needs_input',
  'blocked',
];

/**
 * Reads activity from the same home cache the orchestrator page uses.
 * @param projectId - The project, or null to skip the lookup.
 * @returns Whether its orchestrator is starting, working or waiting for the user.
 */
export function useOrchestratorActive(projectId: string | null): boolean {
  const { data } = useQuery({
    ...orchestratorHomeQuery(projectId ?? ''),
    enabled: projectId !== null,
    refetchInterval: SCOPE_SESSIONS_REFRESH_MS,
  });
  return data?.session != null && ACTIVE_ORCHESTRATOR_ACTIVITIES.includes(data.session.activity);
}
