import type { ResourceDecision, ResourceRequest, ResourceRequestState } from '@app/protocol';
import { useMutation } from '@tanstack/react-query';
import { useId } from 'react';
import { formatDateTime } from '../../../lib/format';
import { errorMessage } from '../../../lib/http';
import { Button } from '../../../ui/Button';
import { Icon } from '../../../ui/Icon';
import { answerResourceRequest } from '../api';
import { formatBytes } from '../composer/attachments';
import { CollapsedLine } from './CollapsedLine';

const LABELS: Record<Exclude<ResourceRequestState, 'pending'>, string> = {
  applying: 'Applying resource limits',
  approved: 'Resource request approved',
  denied: 'Resource request denied',
  expired: 'Resource request expired',
  failed: 'Resource change failed',
};

/**
 * Shows requested CPU and memory and lets the session owner decide a pending request.
 * @param props - Session, request and whether the viewer can answer it.
 * @returns An approval card or the recorded outcome.
 */
export function ResourceRequestCard({
  sessionId,
  request,
  canAnswer,
}: {
  sessionId: string;
  request: ResourceRequest;
  canAnswer: boolean;
}) {
  const titleId = useId();
  const mutation = useMutation({
    mutationFn: (decision: ResourceDecision['decision']) =>
      answerResourceRequest(sessionId, request.id, decision),
  });
  const result = request.state === 'pending' ? (mutation.data ?? request) : request;
  const limits = `${String(result.limits.cpus)} CPU · ${formatBytes(result.limits.memoryBytes)} memory`;
  if (result.state !== 'pending') {
    return (
      <div role="status">
        <CollapsedLine icon={<Icon name="shield" size={15} />}>
          {LABELS[result.state]} · {limits}
        </CollapsedLine>
        {result.message !== null && (
          <p className="m-0 pl-6 text-secondary text-ink-3">{result.message}</p>
        )}
      </div>
    );
  }
  return (
    <section
      aria-labelledby={titleId}
      className="flex flex-col gap-3.5 rounded-card border border-orange/30 bg-orange/[0.07] px-4 py-3.5"
    >
      <div className="flex items-start gap-3">
        <span className="inline-flex size-7 flex-none items-center justify-center rounded-control bg-orange/[0.14] text-orange">
          <Icon name="shield" />
        </span>
        <div className="flex min-w-0 flex-col gap-0.5">
          <h3 id={titleId} className="m-0 text-[15px]/[22px] font-semibold">
            Sandbox resource request
          </h3>
          <p className="m-0 text-secondary text-ink-2">{limits}</p>
          {result.reason !== null && (
            <p className="m-0 text-secondary break-words text-ink-3">{result.reason}</p>
          )}
          <p className="m-0 text-secondary text-ink-3">
            Expires <time dateTime={result.expiresAt}>{formatDateTime(result.expiresAt)}</time>
          </p>
        </div>
      </div>
      {canAnswer ? (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="primary"
            className="h-8 mobile:h-10"
            disabled={mutation.isPending}
            onClick={() => {
              mutation.mutate('approve');
            }}
          >
            Approve
          </Button>
          <Button
            className="h-8 mobile:h-10"
            disabled={mutation.isPending}
            onClick={() => {
              mutation.mutate('deny');
            }}
          >
            Deny
          </Button>
          {mutation.isError && (
            <p role="alert" className="m-0 text-secondary text-red">
              {errorMessage(mutation.error)}
            </p>
          )}
        </div>
      ) : (
        <p className="m-0 text-secondary text-ink-3">Waiting for the session owner.</p>
      )}
    </section>
  );
}
