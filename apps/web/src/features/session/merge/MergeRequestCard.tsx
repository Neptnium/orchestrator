import {
  MERGE_METHOD_LABELS,
  type MergeMethod,
  type MergeRequest,
  type MergeRequestDecision,
  type MergeRequestState,
} from '@app/protocol';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useId, useState } from 'react';
import { errorMessage } from '../../../lib/http';
import { Button } from '../../../ui/Button';
import { DropdownTrigger } from '../../../ui/DropdownTrigger';
import { Menu } from '../../../ui/Menu';
import { Icon } from '../../../ui/Icon';
import { Textarea } from '../../../ui/Textarea';
import { infoKeys } from '../panels/info/queries';
import { sessionKeys } from '../queries';
import { CollapsedLine } from '../timeline/CollapsedLine';
import { decideMergeRequest, mergeOptionsQuery } from './api';

/** The one-line outcome of a decided request. */
const OUTCOMES: Record<Exclude<MergeRequestState, 'pending'>, string> = {
  merged: 'Merge request approved',
  declined: 'Merge request declined',
  expired: 'Merge request expired',
  failed: 'Merge request failed',
};

/** Props of {@link MergeRequestCard}. */
export interface MergeRequestCardProps {
  /** Session of the request. */
  sessionId: string;
  /** The request. */
  request: MergeRequest;
  /** Whether the viewer can merge, and so decide. */
  canDecide: boolean;
}

/**
 * A merge request in the session timeline: who asked, for which pull request
 * and head, with Approve (merges) and Decline (with a reason) for people who
 * can merge; the outcome once decided.
 *
 * @param props - See {@link MergeRequestCardProps}.
 * @returns The card, or the outcome line.
 */
export function MergeRequestCard({ sessionId, request, canDecide }: MergeRequestCardProps) {
  const titleId = useId();
  const queryClient = useQueryClient();
  const [declining, setDeclining] = useState(false);
  const [reason, setReason] = useState('');
  const [chosen, setChosen] = useState<MergeMethod | null>(null);
  const options = useQuery({
    ...mergeOptionsQuery(sessionId),
    enabled: canDecide && request.state === 'pending',
  });
  const decide = useMutation({
    mutationFn: (decision: MergeRequestDecision) =>
      decideMergeRequest(sessionId, request.id, decision),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: sessionKeys.session(sessionId) });
      void queryClient.invalidateQueries({ queryKey: infoKeys.pullRequest(sessionId) });
    },
  });
  const result = request.state === 'pending' ? (decide.data ?? request) : request;
  const who = result.origin === 'agent' ? 'The agent' : (result.requesterName ?? 'Someone');
  const pr = `PR #${String(result.pullRequestNumber)}`;
  // The approver merges with a method the repository allows: the request's when it can.
  const methods = options.data?.methods ?? [result.method];
  const fallback = methods.includes(result.method)
    ? result.method
    : options.data !== undefined && methods.includes(options.data.defaultMethod)
      ? options.data.defaultMethod
      : (methods[0] ?? result.method);
  const method = chosen !== null && methods.includes(chosen) ? chosen : fallback;
  if (result.state !== 'pending') {
    const by = result.deciderName === null ? '' : ` by ${result.deciderName}`;
    return (
      <div role="status">
        <CollapsedLine icon={<Icon name="pull-request" size={15} />}>
          {OUTCOMES[result.state]}
          {result.state === 'merged' || result.state === 'declined' ? by : ''} · {pr}
        </CollapsedLine>
        {result.message !== null && (
          <p className="m-0 pl-6 text-secondary break-words text-ink-3">{result.message}</p>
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
          <Icon name="pull-request" />
        </span>
        <div className="flex min-w-0 flex-col gap-0.5">
          <h3 id={titleId} className="m-0 text-[15px]/[22px] font-semibold">
            Merge requested
          </h3>
          <p className="m-0 text-secondary text-ink-2">
            {who} asked to merge {pr} · {MERGE_METHOD_LABELS[result.method]}
          </p>
          {result.note !== null && (
            <p className="m-0 text-secondary break-words whitespace-pre-wrap text-ink-3">
              {result.note}
            </p>
          )}
          <p className="m-0 text-secondary text-ink-3">
            At <span className="mono">{result.headSha.slice(0, 7)}</span>. It expires if new commits
            are pushed.
          </p>
        </div>
      </div>
      {!canDecide ? (
        <p className="m-0 text-secondary text-ink-3">Waiting for someone who can merge.</p>
      ) : declining ? (
        <form
          className="flex flex-col gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (reason.trim() === '') return;
            decide.mutate({ decision: 'decline', reason: reason.trim() });
          }}
        >
          <Textarea
            label="Why decline?"
            value={reason}
            maxLength={1000}
            required
            autoFocus
            onChange={(event) => {
              setReason(event.target.value);
            }}
          />
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="submit"
              variant="destructive"
              className="h-8 mobile:h-10"
              disabled={decide.isPending || reason.trim() === ''}
            >
              {decide.isPending ? 'Declining…' : 'Decline'}
            </Button>
            <Button
              variant="secondary"
              className="h-8 mobile:h-10"
              disabled={decide.isPending}
              onClick={() => {
                setDeclining(false);
              }}
            >
              Cancel
            </Button>
          </div>
        </form>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <Menu<MergeMethod>
            label="Merge method"
            items={methods.map((value) => ({ value, label: MERGE_METHOD_LABELS[value] }))}
            value={method}
            onSelect={setChosen}
            className="min-w-[220px]"
            renderTrigger={(props) => (
              <DropdownTrigger
                {...props}
                disabled={decide.isPending || methods.length < 2}
                aria-label={`Merge method: ${MERGE_METHOD_LABELS[method]}`}
                className="h-8 mobile:h-10"
              >
                <span className="clip">{MERGE_METHOD_LABELS[method]}</span>
              </DropdownTrigger>
            )}
          />
          <Button
            variant="primary"
            className="h-8 mobile:h-10"
            disabled={decide.isPending || options.isPending}
            onClick={() => {
              decide.mutate({ decision: 'approve', method });
            }}
          >
            {decide.isPending ? 'Merging…' : 'Approve and merge'}
          </Button>
          <Button
            variant="secondary"
            className="h-8 mobile:h-10"
            disabled={decide.isPending}
            onClick={() => {
              decide.reset();
              setDeclining(true);
            }}
          >
            Decline
          </Button>
        </div>
      )}
      {decide.isError && (
        <p role="alert" className="m-0 text-secondary text-red">
          {errorMessage(decide.error)}
        </p>
      )}
    </section>
  );
}
