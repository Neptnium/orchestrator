import { SessionsSection } from '../features/projects/SessionsSection';
import { NewTaskButton } from '../features/session/NewTaskButton';

/**
 * The sidebar's "Sessions" group: the project-less sessions of the projects
 * feature, with the session feature's `+` (its "New task" dialog starts a
 * session outside any project). Composed here because features do not
 * import each other.
 *
 * @returns The section.
 */
export function SessionsGroup() {
  return <SessionsSection action={<NewTaskButton variant="group" />} />;
}
