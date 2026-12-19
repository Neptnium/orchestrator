import { createRoute } from '@tanstack/react-router';
import { shellRoute } from '../../app/shell-route';
import { TaskSyncPage } from './TaskSyncPage';

/** Signed-in Task Sync page: rules and synced issues of a project. */
export const taskSyncRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: '/task-sync',
  component: TaskSyncPage,
});
