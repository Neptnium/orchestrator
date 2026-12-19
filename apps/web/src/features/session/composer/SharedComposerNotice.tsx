import type { ComposerLease } from '@app/protocol';
import { Button } from '../../../ui/Button';

/**
 * Shows the current writer and allows authorized takeover.
 * @param props - Lease state and takeover controls.
 * @returns The shared composer notice, when there is a lease or status to show.
 */
export function SharedComposerNotice({
  lease,
  viewerId,
  canTakeOver,
  takingOver,
  error,
  onTakeOver,
}: {
  lease: ComposerLease | null | undefined;
  viewerId: string | undefined;
  canTakeOver: boolean;
  takingOver: boolean;
  error: string | null;
  onTakeOver: () => void;
}) {
  if (lease?.active !== true && !canTakeOver && error === null) return null;
  const status =
    lease?.active === true
      ? lease.userId === viewerId
        ? 'You are writing…'
        : `${lease.name} is writing…`
      : canTakeOver
        ? 'The composer is available'
        : '';
  return (
    <div className="mx-3.5 flex min-w-0 items-center gap-2 rounded-t-card border border-b-0 border-line bg-surface px-3 py-1 text-secondary mobile:mx-3">
      <div role="status" className="min-w-0 flex-1">
        {status !== '' && (
          <p className="clip m-0 text-ink" title={status}>
            {status}
          </p>
        )}
        {error !== null && error !== status && (
          <p className="clip m-0 text-red" title={error}>
            {error}
          </p>
        )}
      </div>
      {canTakeOver && (
        <Button type="button" touchTarget disabled={takingOver} onClick={onTakeOver}>
          Take over
        </Button>
      )}
    </div>
  );
}
