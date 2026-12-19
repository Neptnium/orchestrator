import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import { errorMessage } from '../../lib/http';
import { Modal } from '../../ui/Modal';
import { NewTaskForm, useCreateProjectTask } from './NewTaskForm';
import { projectQuery } from './queries';
import { useProjectStreamHub } from './use-project-stream';

/** Props of {@link ProjectTaskDialog}. */
export interface ProjectTaskDialogProps {
  /** Whether the dialog is shown. */
  open: boolean;
  /** Closes it; focus goes back to the control that opened it. */
  onClose: () => void;
  /** Project the task starts in. */
  projectId: string;
}

/**
 * The "+ Task" dialog of a project, given its id: the task and agent form
 * ({@link NewTaskForm}) once the project is known. The project comes from
 * its stream when someone follows it (the board does), else from
 * `GET /api/projects/:id`. It cannot be closed while the worker is being
 * created. The app mounts one, opened with `openProjectTask(projectId)`
 * (`project-dialogs.tsx`).
 *
 * @param props - Open state, close handler and project id.
 * @returns The dialog.
 */
export function ProjectTaskDialog({ open, onClose, projectId }: ProjectTaskDialogProps) {
  const hub = useProjectStreamHub();
  const titleRef = useRef<HTMLTextAreaElement>(null);
  const query = useQuery({
    ...projectQuery(projectId),
    enabled: open,
    initialData: () => hub.getState(projectId).data?.project ?? undefined,
  });
  const project = query.data;
  const loaded = project !== undefined;
  const mutation = useCreateProjectTask(projectId, onClose);
  const close = (): void => {
    // No closing while the sandbox is being created: its answer opens the session.
    if (mutation.isPending) return;
    mutation.reset();
    onClose();
  };

  // The modal focuses its first control on open; the title once the project is known.
  useEffect(() => {
    if (open && loaded) titleRef.current?.focus();
  }, [open, loaded]);

  let body;
  if (project !== undefined) {
    body = (
      <NewTaskForm project={project} titleRef={titleRef} mutation={mutation} onCancel={close} />
    );
  } else if (query.error !== null) {
    body = (
      <p role="alert" className="m-0 text-secondary text-red">
        Could not load the project: {errorMessage(query.error)}
      </p>
    );
  } else {
    body = <p className="m-0 text-secondary text-ink-3">Loading the project…</p>;
  }
  return (
    <Modal
      open={open}
      onClose={close}
      title="New task"
      className="max-w-[520px]"
      initialFocusRef={titleRef}
      closeOnVeilClick={false}
      dismissible={!mutation.isPending}
    >
      {open && body}
    </Modal>
  );
}
