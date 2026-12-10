import { useMutation } from '@tanstack/react-query';
import { answerPermission } from '../../lib/api';
import { errorMessage } from '../../lib/http';
import type { PermissionItem } from '../../lib/timeline';
import { Button } from '../Button';

/**
 * Describes how a permission request ended.
 *
 * @param item - A request that is no longer pending.
 * @returns One sentence.
 */
function outcome(item: PermissionItem): string {
  if (item.resolution === null) return 'Not answered: the turn ended.';
  const { decision, source } = item.resolution;
  if (source === 'cancelled') return 'Cancelled with the turn.';
  return decision === 'allow' ? 'Allowed.' : 'Denied.';
}

/**
 * Highlighted card of a permission request, with Allow and Deny buttons while
 * it is pending and the decision once resolved.
 *
 * @remarks
 * The buttons stay disabled after a successful answer until the
 * `permission.resolved` event arrives; an error re-enables them.
 *
 * @param props - The session id and the permission item.
 * @returns The card.
 */
export function PermissionCard({ sessionId, item }: { sessionId: string; item: PermissionItem }) {
  const mutation = useMutation({
    mutationFn: (decision: 'allow' | 'deny') =>
      answerPermission(sessionId, item.requestId, decision),
  });
  const pending = item.state === 'pending';
  const busy = mutation.isPending || mutation.isSuccess;
  const headingId = `permission-${item.requestId}`;
  return (
    <section
      aria-labelledby={headingId}
      className={
        pending
          ? 'rounded-lg border-2 border-amber-400 bg-amber-50 p-3 dark:border-amber-500 dark:bg-amber-950/40'
          : 'rounded-lg border border-zinc-200 p-3 dark:border-zinc-800'
      }
    >
      <p className="text-xs font-semibold tracking-wide text-amber-700 uppercase dark:text-amber-400">
        Permission request
      </p>
      <h3 id={headingId} className="mt-1 font-medium break-words">
        {item.title}
      </h3>
      {item.description !== null && (
        <p className="mt-1 text-sm break-words text-zinc-700 dark:text-zinc-300">
          {item.description}
        </p>
      )}
      {pending ? (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <Button
            variant="primary"
            disabled={busy}
            onClick={() => {
              mutation.mutate('allow');
            }}
          >
            Allow
          </Button>
          <Button
            variant="secondary"
            disabled={busy}
            onClick={() => {
              mutation.mutate('deny');
            }}
          >
            Deny
          </Button>
          {busy && (
            <span className="text-sm text-zinc-600 dark:text-zinc-400" role="status">
              {mutation.variables === 'allow' ? 'Allowing…' : 'Denying…'}
            </span>
          )}
          {mutation.isError && (
            <span role="alert" className="text-sm text-red-600 dark:text-red-400">
              {errorMessage(mutation.error)}
            </span>
          )}
        </div>
      ) : (
        <p className="mt-2 text-sm font-medium">{outcome(item)}</p>
      )}
    </section>
  );
}
