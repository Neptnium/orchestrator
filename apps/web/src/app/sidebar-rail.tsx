import { ProjectsRail } from '../features/projects/ProjectsRail';
import { NewTaskButton } from '../features/session/NewTaskButton';

/**
 * The compact cross-feature portion of the main sidebar.
 * @returns The new task action and project links.
 */
export function SidebarRail() {
  return (
    <>
      <div className="flex h-[34px] flex-none items-center">
        <NewTaskButton variant="group" />
      </div>
      <ProjectsRail />
    </>
  );
}
