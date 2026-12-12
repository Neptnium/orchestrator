import { SidebarGroup } from '../../shell/SidebarGroup';
import { NewTaskButton } from './NewTaskButton';
import { SessionList } from './SessionList';

/**
 * Sidebar section: the "Sessions" group with its `+` (new task) and a row
 * per session.
 *
 * @returns The section.
 */
export function SessionsSection() {
  return (
    <SidebarGroup id="sessions" title="Sessions" action={<NewTaskButton variant="group" />}>
      <SessionList />
    </SidebarGroup>
  );
}
