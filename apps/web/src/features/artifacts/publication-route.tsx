import { PUBLISHED_ARTIFACT_VIEW_PATH } from '@app/protocol';
import { createRoute } from '@tanstack/react-router';
import { rootRoute } from '../../routes/root';
import { PublishedArtifactPage } from './PublishedArtifactPage';

/** Public snapshot viewer outside the signed-in shell. */
export const publicationRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: PUBLISHED_ARTIFACT_VIEW_PATH,
  component: PublishedArtifactPage,
});
