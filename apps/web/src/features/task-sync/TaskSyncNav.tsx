import { linkOptions } from '@tanstack/react-router';
import { NavItem } from '../../shell/NavItem';
import { SidebarGroup } from '../../shell/SidebarGroup';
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
 * The sidebar's "Factory" group: where work reaches agents by itself.
 * @returns The group with its Task Sync link, or nothing without projects.
 */
export function FactorySection() {
  if (!useHasProjects()) return null;
  return (
    <SidebarGroup id="factory" title="Factory">
      <NavItem item={taskSync} />
    </SidebarGroup>
  );
}

/**
 * The Factory group in the collapsed desktop rail: its icon link.
 * @returns The rail link.
 */
export function FactoryRail() {
  if (!useHasProjects()) return null;
  return <NavItem item={taskSync} collapsed />;
}
