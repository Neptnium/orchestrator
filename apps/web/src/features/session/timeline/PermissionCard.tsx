import { useMutation } from '@tanstack/react-query';
import { useId } from 'react';
import { useSessionAccess } from '../../../lib/session-access';
import { errorMessage } from '../../../lib/http';
import type { PermissionItem } from './items';
import { Button } from '../../../ui/Button';
import { Icon } from '../../../ui/Icon';
import { answerPermission } from '../api';
import { CollapsedLine } from './CollapsedLine';

/**
 * Describes how a permission request ended.
 *
 * @param item - A request that is no longer pending.
 * @returns A short prefix ("Allowed", "Denied", ...).
 */
function outcome(item: PermissionItem): string {
  if (item.resolution === null) return 'Not answered, the turn ended';
  const { decision, source } = item.resolution;
  if (source === 'cancelled') return 'Cancelled with the turn';
  return decision === 'allow' ? 'Allowed' : 'Denied';
}

/** Props of {@link PermissionCard}. */
export interface PermissionCardProps {
  /** Session id, for the answer. */
  sessionId: string;
  /** The permission request. */
  item: PermissionItem;
}

/**
 * A permission request (SPEC.md "Permission request" card): orange-tinted
 * card with a shield tile, what the agent asks, and Allow (primary) and Deny.
 * Once answered it shrinks to a collapsed line with the outcome.
 *
 * @remarks
 * The buttons stay disabled after a successful answer until the
 * `permission.resolved` event arrives; an error re-enables them.
 *
 * @param props - Session id and request.
 * @returns The card or line.
 */
export function PermissionCard({ sessionId, item }: PermissionCardProps) {
  const headingId = useId();
  const reason = useSessionAccess()('session.approve_permission');
  const mutation = useMutation({
    mutationFn: (decision: 'allow' | 'deny') =>
      answerPermission(sessionId, item.requestId, decision),
  });
  if (item.state !== 'pending') {
    return (
      <CollapsedLine icon={<Icon name="shield" size={15} />}>
        {outcome(item)}: {item.title}
      </CollapsedLine>
    );
  }
  const busy = mutation.isPending || mutation.isSuccess;
  return (
    <section
      aria-labelledby={headingId}
      className="flex flex-col gap-3.5 rounded-card border border-orange/30 bg-orange/[0.07] px-4 py-3.5"
    >
      <div className="flex items-start gap-3">
        <span className="inline-flex size-7 flex-none items-center justify-center rounded-control bg-orange/[0.14] text-orange">
          <Icon name="shield" />
        </span>
        <div className="flex min-w-0 flex-col gap-0.5">
          <h3 id={headingId} className="m-0 text-[15px]/[22px] font-semibold break-words">
            <span className="sr-only">Permission request: </span>
            {item.title}
          </h3>
          {item.description !== null && (
            <p className="m-0 text-secondary break-words text-ink-3">{item.description}</p>
          )}
        </div>
      </div>
      {reason === null ? (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="primary"
            disabled={busy}
            onClick={() => {
              mutation.mutate('allow');
            }}
            className="h-8 mobile:h-10"
          >
            Allow
          </Button>
          <Button
            disabled={busy}
            onClick={() => {
              mutation.mutate('deny');
            }}
            className="h-8 mobile:h-10"
          >
            Deny
          </Button>
          {busy && (
            <span role="status" className="text-secondary text-ink-3">
              {mutation.variables === 'allow' ? 'Allowing…' : 'Denying…'}
            </span>
          )}
          {mutation.isError && (
            <span role="alert" className="text-secondary text-red">
              {errorMessage(mutation.error)}
            </span>
          )}
        </div>
      ) : (
        <p className="m-0 text-secondary text-ink-3">{reason}</p>
      )}
    </section>
  );
}
