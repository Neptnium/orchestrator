import type { SessionActivity, SessionSummary } from '@app/protocol';
import { useQuery } from '@tanstack/react-query';
import { scopeSessionsQuery } from '../projects/queries';
import { useProjectStream } from '../projects/use-project-stream';

/**
 * Activities during which the orchestrator is active: its violet dot shows
 * (the same rule as the sidebar's project row).
 */
export const ACTIVE_ORCHESTRATOR_ACTIVITIES: readonly SessionActivity[] = [
  'starting',
  'working',
  'needs_input',
];

/**
 * Tells whether a project's orchestrator is active.
 *
 * @param sessions - The project's active sessions, or undefined while loading.
 * @returns True when an orchestrator session among them starts, works or waits for the user.
 */
export function isOrchestratorActive(sessions: readonly SessionSummary[] | undefined): boolean {
  return (
    sessions?.some(
      (session) =>
        session.role === 'orchestrator' &&
        ACTIVE_ORCHESTRATOR_ACTIVITIES.includes(session.activity),
    ) ?? false
  );
}

/**
 * Whether a project's orchestrator is active, from the project's sessions:
 * its stream when the page holds it (`live`), else the list the sidebar
 * polls (the same query, so no request of its own when the sidebar shows
 * the project).
 *
 * @remarks
 * A live page reads the stream only: polling there too would fill the
 * scope's session list that the board falls back on, and hide a project
 * that does not exist behind an empty board.
 *
 * @param projectId - The project, or null to skip the lookup.
 * @param live - The page holds the project's stream (the sessions list or board).
 * @returns True while the orchestrator starts, works or waits for the user.
 */
export function useOrchestratorActive(projectId: string | null, live: boolean): boolean {
  const stream = useProjectStream(live ? projectId : null);
  const polled = useQuery({
    ...scopeSessionsQuery(projectId ?? 'none'),
    enabled: !live && projectId !== null,
  });
  return isOrchestratorActive(live ? stream?.data?.sessions : polled.data);
}
