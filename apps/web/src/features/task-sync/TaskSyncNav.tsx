import { linkOptions } from '@tanstack/react-router';
import { NavItem } from '../../shell/NavItem';
import type { SidebarNavItem } from '../../shell/extensions';
import { featureUnavailable } from '../automations/api';
import { useProjects } from '../projects/queries';

const taskSync: SidebarNavItem = {
  id: 'task-sync',
  label: 'Task Sync',
  icon: 'refresh',
  link: linkOptions({ to: '/task-sync' }),
};

/**
 * Whether the server has the projects API, which Task Sync needs (servers
 * before projects keep their plain session list).
 * @returns False when the projects API is missing.
 */
function useHasProjects() {
  const projects = useProjects();
  return !(projects.isError && featureUnavailable(projects.error));
}

/**
 * The Task Sync row of the sidebar's Factory group (after Jobs).
 * @returns The link, or nothing without the projects API.
 */
export function TaskSyncNavItem() {
  if (!useHasProjects()) return null;
  return <NavItem item={taskSync} />;
}

/**
 * The Task Sync entry of the Factory group in the collapsed desktop rail.
 * @returns The icon link, or nothing without the projects API.
 */
export function TaskSyncRailItem() {
  if (!useHasProjects()) return null;
  return <NavItem item={taskSync} collapsed />;
}
