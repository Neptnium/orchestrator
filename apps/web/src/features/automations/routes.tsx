import { createRoute } from '@tanstack/react-router';
import { shellRoute } from '../../app/shell-route';
import { ArtifactsPage } from './ArtifactsPage';
import { AutomationsPage } from './AutomationsPage';

/** Signed-in project automation list and editor. */
export const automationsRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: '/automations',
  component: AutomationsPage,
});

/** Signed-in project artifact list. */
export const artifactsRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: '/artifacts',
  component: ArtifactsPage,
});
