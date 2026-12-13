import { useEffect, useSyncExternalStore } from 'react';
import { useOrganizationAccess } from '../organizations/access';
import { useProjectAccess } from './queries';
import { CreateProjectModal } from './CreateProjectModal';
import { ProjectTaskDialog } from './ProjectTaskDialog';

/*
 * The projects feature's dialogs, mounted once by the signed-in layout
 * (`app/shell-route.tsx`) like the "New task" dialog: a creation in progress
 * outlives the button that opened it (a project row in the phone drawer,
 * which a rotation removes), and one form at a time can run.
 */

/** Which dialog is open: "New project", a project's "+ Task", or none. */
export type ProjectDialog = { kind: 'create-project' } | { kind: 'task'; projectId: string } | null;

/** Components following the open dialog. */
const listeners = new Set<() => void>();

/** The open dialog. */
let current: ProjectDialog = null;

/**
 * Sets the open dialog and notifies the followers.
 *
 * @param next - New state.
 */
function setDialog(next: ProjectDialog): void {
  current = next;
  for (const listener of listeners) listener();
}

/**
 * Subscribes to the open dialog.
 *
 * @param listener - Called on every change.
 * @returns The unsubscribe function.
 */
function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Opens the "New project" dialog (no effect while a dialog is open). */
export function openCreateProject(): void {
  if (current === null) setDialog({ kind: 'create-project' });
}

/**
 * Opens a project's "+ Task" dialog (no effect while a dialog is open).
 *
 * @param projectId - The project the worker starts in.
 */
export function openProjectTask(projectId: string): void {
  if (current === null) setDialog({ kind: 'task', projectId });
}

/** Closes the open dialog. */
export function closeProjectDialog(): void {
  if (current !== null) setDialog(null);
}

/**
 * The open dialog of the projects feature.
 *
 * @returns The dialog, or null.
 */
export function useProjectDialog(): ProjectDialog {
  return useSyncExternalStore(
    subscribe,
    () => current,
    () => null,
  );
}

/**
 * The "New project" and "+ Task" dialogs, mounted once by the signed-in
 * layout; entry points open them with {@link openCreateProject} and
 * {@link openProjectTask}.
 *
 * @returns The dialogs.
 */
export function ProjectDialogs() {
  const dialog = useProjectDialog();
  const canCreate = useOrganizationAccess(undefined)('project.create') === null;
  const canStart =
    useProjectAccess(dialog?.kind === 'task' ? dialog.projectId : null)('session.create') === null;
  // Leaving the shell (logging out) forgets the open dialog.
  useEffect(() => closeProjectDialog, []);
  return (
    <>
      <CreateProjectModal
        open={dialog?.kind === 'create-project' && canCreate}
        onClose={closeProjectDialog}
      />
      {dialog?.kind === 'task' && canStart && (
        <ProjectTaskDialog open projectId={dialog.projectId} onClose={closeProjectDialog} />
      )}
    </>
  );
}
