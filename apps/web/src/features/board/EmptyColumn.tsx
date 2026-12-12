import type { Project } from '@app/protocol';
import { useState } from 'react';
import { Button } from '../../ui/Button';
import { NewTaskModal } from '../projects/NewTaskModal';

/** Props of {@link EmptyColumn}. */
export interface EmptyColumnProps {
  /** What the column says ("No sessions in review", "No matches"). */
  text: string;
  /** Offer "+ Task" (the Building column, when no search hides its cards). */
  newTask: boolean;
  /** The project new tasks start in; null until it loads (no "+ Task" then). */
  project: Project | null;
}

/**
 * The empty column of V2BoardCards.html: a dashed box with a short text,
 * and the ghost "+ Task" button opening the project's "New task" dialog
 * (not for an archived project: the server refuses new sessions there).
 *
 * @param props - Text, whether to offer a new task, and the project.
 * @returns The box.
 */
export function EmptyColumn({ text, newTask, project }: EmptyColumnProps) {
  const [open, setOpen] = useState(false);
  const canStart = newTask && project !== null && project.archivedAt === null;
  return (
    <div className="flex h-[114px] flex-col items-center justify-center gap-2.5 rounded-card border border-dashed border-line-strong px-4 text-center">
      <p className="m-0 text-secondary text-ink-3">{text}</p>
      {canStart && (
        <>
          <Button
            icon="plus"
            aria-label="New task"
            aria-haspopup="dialog"
            onClick={() => {
              setOpen(true);
            }}
            className="h-[30px]! gap-1.5! text-secondary! font-medium mobile:h-10!"
          >
            Task
          </Button>
          <NewTaskModal
            open={open}
            project={project}
            onClose={() => {
              setOpen(false);
            }}
          />
        </>
      )}
    </div>
  );
}
