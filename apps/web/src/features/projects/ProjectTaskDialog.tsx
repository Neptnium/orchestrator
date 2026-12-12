import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import { errorMessage } from '../../lib/http';
import { Modal } from '../../ui/Modal';
import { NewTaskForm } from './NewTaskModal';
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
 * The "+ Task" dialog of a project, for callers that hold only its id (the
 * board's empty columns): the same form as {@link NewTaskForm}, once the
 * project is known. It comes from the project's stream when someone follows
 * it (the board does), else from `GET /api/projects/:id`.
 *
 * @param props - Open state, close handler and project id.
 * @returns The dialog.
 */
export function ProjectTaskDialog({ open, onClose, projectId }: ProjectTaskDialogProps) {
  const hub = useProjectStreamHub();
  const titleRef = useRef<HTMLInputElement>(null);
  const query = useQuery({
    ...projectQuery(projectId),
    enabled: open,
    initialData: () => hub.getState(projectId).data?.project ?? undefined,
  });
  const project = query.data;
  const loaded = project !== undefined;

  // The modal focuses its first control on open; the title once the project is known.
  useEffect(() => {
    if (open && loaded) titleRef.current?.focus();
  }, [open, loaded]);

  let body;
  if (project !== undefined) {
    body = (
      <NewTaskForm project={project} titleRef={titleRef} onCreated={onClose} onCancel={onClose} />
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
      onClose={onClose}
      title="New task"
      className="max-w-[520px]"
      initialFocusRef={titleRef}
      closeOnVeilClick={false}
    >
      {open && body}
    </Modal>
  );
}
