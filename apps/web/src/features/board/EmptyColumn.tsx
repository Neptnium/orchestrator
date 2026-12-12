import { useState } from 'react';
import { Button } from '../../ui/Button';
import { CreateSessionModal } from '../session/CreateSessionModal';

/** Props of {@link EmptyColumn}. */
export interface EmptyColumnProps {
  /** What the column says ("No sessions in review", "No matches"). */
  text: string;
  /** Offer "+ Task" (the Building column, when no search hides its cards). */
  newTask: boolean;
}

/**
 * The empty column of V2BoardCards.html: a dashed box with a short text,
 * and the ghost "+ Task" button opening the "New task" dialog.
 *
 * @param props - Text, and whether to offer a new task.
 * @returns The box.
 */
export function EmptyColumn({ text, newTask }: EmptyColumnProps) {
  const [open, setOpen] = useState(false);
  return (
    <div className="flex h-[114px] flex-col items-center justify-center gap-2.5 rounded-card border border-dashed border-line-strong px-4 text-center">
      <p className="m-0 text-secondary text-ink-3">{text}</p>
      {newTask && (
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
          <CreateSessionModal
            open={open}
            onClose={() => {
              setOpen(false);
            }}
          />
        </>
      )}
    </div>
  );
}
