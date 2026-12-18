import { ArtifactCatalogQuerySchema } from '@app/protocol';
import { createRoute } from '@tanstack/react-router';
import { shellRoute } from '../../app/shell-route';
import { CatalogPage } from './CatalogPage';

const scopeSchema = ArtifactCatalogQuerySchema.pick({ projectId: true, sessionId: true });

/** Signed-in artifact catalog across projects and sessions. */
export const catalogRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: '/artifact-catalog',
  validateSearch: (search) => {
    const scope = scopeSchema.safeParse(search);
    return scope.success ? scope.data : {};
  },
  component: CatalogRoute,
});

function CatalogRoute() {
  const { projectId, sessionId } = catalogRoute.useSearch();
  return (
    <CatalogPage
      key={`${projectId ?? ''}:${sessionId ?? ''}`}
      initialProject={projectId}
      initialSession={sessionId}
    />
  );
}
