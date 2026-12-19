import { ArtifactCatalogQuerySchema, IdSchema, type ProjectScope } from '@app/protocol';
import { createRoute } from '@tanstack/react-router';
import { shellRoute } from '../../app/shell-route';
import { CatalogPage } from './CatalogPage';

const scopeSchema = ArtifactCatalogQuerySchema.pick({ projectId: true, sessionId: true });

/** Signed-in artifact catalog across projects and sessions. */
export const catalogRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: '/artifact-catalog',
  validateSearch: (
    search,
  ): { projectId?: ProjectScope; sessionId?: string; artifactId?: string } => {
    const project = scopeSchema.shape.projectId.safeParse(search['projectId']);
    const session = scopeSchema.shape.sessionId.safeParse(search['sessionId']);
    return {
      projectId: project.success ? project.data : undefined,
      sessionId: session.success ? session.data : undefined,
      artifactId: IdSchema.safeParse(search['artifactId']).data,
    };
  },
  component: CatalogRoute,
});

function CatalogRoute() {
  const { projectId, sessionId, artifactId } = catalogRoute.useSearch();
  return (
    <CatalogPage
      key={`${projectId ?? ''}:${sessionId ?? ''}`}
      initialProject={projectId}
      initialSession={sessionId}
      linkedArtifactId={artifactId}
    />
  );
}
