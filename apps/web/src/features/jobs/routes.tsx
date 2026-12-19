import { createRoute } from '@tanstack/react-router';
import { shellRoute } from '../../app/shell-route';
import { JobsPage } from './JobsPage';

/** Signed-in organization jobs page. */
export const jobsRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: '/jobs',
  component: JobsPage,
});
