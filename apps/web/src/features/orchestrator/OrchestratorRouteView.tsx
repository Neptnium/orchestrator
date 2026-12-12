import { OrchestratorPage } from './OrchestratorPage';
import { orchestratorRoute } from './routes';

/**
 * Page of `/projects/$projectId/orchestrator`, loaded on demand. Keys the
 * page by project, so switching projects starts from a fresh home.
 *
 * @returns The page.
 */
export function OrchestratorRouteView() {
  const { projectId } = orchestratorRoute.useParams();
  return <OrchestratorPage key={projectId} projectId={projectId} />;
}
