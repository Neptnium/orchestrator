import { SessionsSection } from '../features/projects/SessionsSection';
import { useProjectsApi } from '../features/projects/use-sidebar';
import { NewTaskButton } from '../features/session/NewTaskButton';
import { SessionList } from '../features/session/SessionList';
import { SidebarGroup } from '../shell/SidebarGroup';

/**
 * The sidebar's "Sessions" group: the project-less sessions of the projects
 * feature, with the session feature's `+` (its "New task" dialog starts a
 * session outside any project). On a server without the projects API it is
 * the session feature's list, as before projects (every session, with
 * delete for ended ones). Composed here because features do not import each
 * other.
 *
 * @returns The section.
 */
export function SessionsGroup() {
  const api = useProjectsApi();
  if (api === 'missing') {
    return (
      <SidebarGroup id="sessions" title="Sessions" action={<NewTaskButton variant="group" />}>
        <SessionList />
      </SidebarGroup>
    );
  }
  return <SessionsSection action={<NewTaskButton variant="group" />} />;
}
