import { TeamImpactSchema, type TeamImpact } from '@app/protocol';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useRef, type ReactNode } from 'react';
import { apiJson, errorMessage } from '../../lib/http';
import { Button } from '../../ui/Button';
import { Modal } from '../../ui/Modal';

/**
 * A compact teams dialog with a labeled cancel action.
 * @param props - Dialog title, close behavior and content.
 * @returns The dialog.
 */
export function TeamDialog({
  title,
  pending,
  close,
  children,
  initialFocusRef,
}: {
  title: string;
  pending?: boolean;
  close: () => void;
  children: ReactNode;
  initialFocusRef?: React.RefObject<HTMLElement | null>;
}) {
  return (
    <Modal
      open
      onClose={close}
      title={title}
      dismissible={!pending}
      initialFocusRef={initialFocusRef}
      className="w-[min(480px,100%)] [&_button[aria-label=Close]]:hidden"
    >
      {children}
    </Modal>
  );
}

function ImpactList({ people }: TeamImpact) {
  if (people.length === 0)
    return <p className="text-secondary text-ink-3">Everyone keeps their current access.</p>;
  return (
    <ul
      className="m-0 max-h-60 list-none divide-y divide-line overflow-y-auto p-0"
      aria-label="People affected"
    >
      {people.map(({ id, name, resources }) => (
        <li key={id} className="py-2">
          <p className="m-0 break-words text-ui font-medium">{name}</p>
          <ul className="m-0 list-none p-0 text-secondary text-ink-3">
            {resources.map((item) => (
              <li key={item.resourceId} className="break-words">
                {item.name} · {item.kind === 'project' ? 'Project' : 'Session'} ·{' '}
                {item.after === null ? 'Loses access' : 'Changes from write to watch'}
              </li>
            ))}
          </ul>
        </li>
      ))}
    </ul>
  );
}

/**
 * Loads fresh access impact and requires it before applying a removal.
 * @param props - Preview URL, removal action and dialog controls.
 * @returns The confirmation dialog.
 */
export function TeamImpactDialog({
  title,
  previewPath,
  label,
  apply,
  close,
}: {
  title: string;
  previewPath: string;
  label: string;
  apply: () => Promise<void>;
  close: () => void;
}) {
  const cancel = useRef<HTMLButtonElement>(null);
  const preview = useQuery({
    queryKey: ['team-impact', previewPath],
    queryFn: ({ signal }) => apiJson('GET', previewPath, TeamImpactSchema, undefined, signal),
    refetchOnMount: 'always',
    retry: false,
  });
  const removal = useMutation({ mutationFn: apply, onSuccess: close });

  return (
    <TeamDialog title={title} close={close} initialFocusRef={cancel} pending={removal.isPending}>
      <div aria-live="polite">
        {preview.isFetching ? (
          <p className="text-secondary text-ink-3">Checking access impact…</p>
        ) : preview.isError ? (
          <p role="alert" className="text-secondary text-red">
            {errorMessage(preview.error)}
          </p>
        ) : (
          preview.data !== undefined && <ImpactList people={preview.data.people} />
        )}
      </div>
      {removal.isError && (
        <p role="alert" className="text-secondary text-red">
          {errorMessage(removal.error)}
        </p>
      )}
      <div className="mt-4 flex flex-wrap justify-end gap-2">
        {preview.isError && (
          <Button touchTarget onClick={() => void preview.refetch()}>
            Retry
          </Button>
        )}
        <Button ref={cancel} touchTarget onClick={close} disabled={removal.isPending}>
          Cancel
        </Button>
        <Button
          variant="primary"
          touchTarget
          disabled={!preview.isSuccess || preview.isFetching || removal.isPending}
          onClick={() => {
            removal.mutate();
          }}
        >
          {removal.isPending ? 'Removing…' : label}
        </Button>
      </div>
    </TeamDialog>
  );
}
