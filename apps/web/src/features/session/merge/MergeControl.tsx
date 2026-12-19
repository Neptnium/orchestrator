/*
 * The merge control's look and behaviour follow agent-orchestrator's
 * PRActions.tsx (Copyright OrchestratorInc, Apache-2.0): a split button whose
 * primary half merges with the chosen method (green when it can merge, a
 * quiet secondary with the reason when it cannot), and a chevron half whose
 * menu picks the method. Written for this stack; no code copied.
 */
import {
  MERGE_METHOD_LABELS,
  type MergeMethod,
  type PullRequestDetail,
  type SessionDetail,
} from '@app/protocol';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useId, useRef, useState } from 'react';
import { errorMessage } from '../../../lib/http';
import { Button } from '../../../ui/Button';
import { cx } from '../../../ui/cx';
import { Icon } from '../../../ui/Icon';
import { Menu } from '../../../ui/Menu';
import { Modal } from '../../../ui/Modal';
import { Textarea } from '../../../ui/Textarea';
import { Tooltip } from '../../../ui/Tooltip';
import { ConfirmDialog } from '../ConfirmDialog';
import { infoKeys } from '../panels/info/queries';
import { sessionKeys } from '../queries';
import { mergeOptionsQuery, mergePullRequest, requestMerge } from './api';
import { approvalsRefreshMs, approvalsState, manualMergeBlock } from './readiness';

/** Props of {@link MergeControl}. */
export interface MergeControlProps {
  /** The session; `canWrite` and `mergeRequests` come from it. */
  session: SessionDetail;
  /** The pull request, as the server last read it. */
  pullRequest: PullRequestDetail;
}

/** Classes of a muted line under the control. */
const NOTE = 'm-0 text-secondary text-ink-3';

/**
 * Merge control of a session's open pull request: the merge split button for
 * people who can write in the session, "Request merge" for readers.
 *
 * @remarks
 * Disabled, with the reason under it, while the pull request cannot merge
 * by the server's rules (`manualMergeBlock`). The merge names the head the viewer sees, so the server
 * refuses one that moved meanwhile. Nothing for a merged or closed pull request.
 *
 * @param props - See {@link MergeControlProps}.
 * @returns The control, or nothing.
 */
export function MergeControl({ session, pullRequest }: MergeControlProps) {
  const open = pullRequest.state === 'open' || pullRequest.state === 'draft';
  const options = useQuery({
    ...mergeOptionsQuery(session.id, {
      headSha: pullRequest.head.sha,
      reviews: pullRequest.reviews.items
        .map((review) => `${review.id}:${review.state}:${review.commitSha ?? ''}`)
        .join(','),
    }),
    enabled: open,
    placeholderData: (previous) => previous,
    // While the approvals hold the merge, ask again: a lowered requirement
    // changes neither the head nor the reviews.
    refetchInterval: (query) => approvalsRefreshMs(query.state.data),
  });
  if (!open) return null;
  const canMerge = options.data?.canMerge ?? session.canWrite ?? false;
  // The server's rules for a person's merge, not the board's merge row.
  const approvals = approvalsState(options.data?.approvals, pullRequest.head.sha);
  const blocked = manualMergeBlock(pullRequest) ?? approvals.block;
  const defaultMethod = options.data?.defaultMethod ?? 'squash';
  const methods = options.data?.methods ?? [defaultMethod];
  return canMerge ? (
    <MergeButton
      session={session}
      pullRequest={pullRequest}
      methods={methods.length === 0 ? [defaultMethod] : methods}
      defaultMethod={methods.includes(defaultMethod) ? defaultMethod : (methods[0] ?? 'squash')}
      methodsKnown={options.data?.methods != null}
      blocked={blocked}
      loading={options.isPending}
      approvals={approvals.line}
    />
  ) : (
    <RequestMergeButton
      session={session}
      pullRequest={pullRequest}
      method={defaultMethod}
      blocked={pullRequest.state === 'draft' ? blocked : null}
    />
  );
}

/**
 * Invalidates what a merge or a merge request changes.
 *
 * @param sessionId - Session.
 * @returns The refresh.
 */
function useRefresh(sessionId: string): () => void {
  const queryClient = useQueryClient();
  return () => {
    void queryClient.invalidateQueries({ queryKey: sessionKeys.session(sessionId) });
    void queryClient.invalidateQueries({ queryKey: infoKeys.pullRequest(sessionId) });
  };
}

/**
 * The merge split button.
 *
 * @param props - Session, pull request, allowed methods, default, why it is blocked.
 * @returns The button pair, the reason and the last error.
 */
function MergeButton({
  session,
  pullRequest,
  methods,
  methodsKnown,
  defaultMethod,
  blocked,
  loading,
  approvals,
}: {
  session: SessionDetail;
  pullRequest: PullRequestDetail;
  methods: readonly MergeMethod[];
  methodsKnown: boolean;
  defaultMethod: MergeMethod;
  blocked: string | null;
  loading: boolean;
  approvals: string | null;
}) {
  const [chosen, setChosen] = useState<MergeMethod | null>(null);
  // What the open confirmation shows, and so what its merge sends.
  const [confirming, setConfirming] = useState<MergeTarget | null>(null);
  const method = chosen !== null && methods.includes(chosen) ? chosen : defaultMethod;
  const reasonId = useId();
  const refresh = useRefresh(session.id);
  const merge = useMutation({
    mutationFn: (target: MergeTarget) =>
      mergePullRequest(session.id, {
        method: target.method,
        expectedHeadSha: target.headSha,
        pullRequestNumber: target.number,
      }),
    onSettled: refresh,
  });
  const ready = blocked === null && !loading;
  const label = MERGE_METHOD_LABELS[method];
  const current = mergeTarget(pullRequest, method);
  // The pull request or the method moved under the open confirmation: what
  // it shows is no longer what would merge, so it closes and asks again.
  const stale = confirming !== null && !merge.isPending && !sameTarget(confirming, current);
  return (
    <div className="flex min-w-0 flex-col gap-1 self-stretch">
      <div className="flex w-full items-stretch" role="group" aria-label="Merge">
        <Button
          variant={ready ? 'primary' : 'secondary'}
          size="sm"
          touchTarget
          icon="pull-request"
          aria-label={`${label}: PR #${String(pullRequest.number)}`}
          aria-describedby={blocked === null ? undefined : reasonId}
          title={blocked ?? undefined}
          disabled={!ready || merge.isPending}
          onClick={() => {
            // A merge cannot be undone: say what it does first.
            merge.reset();
            setConfirming(current);
          }}
          className={cx(
            'min-w-0 flex-1! rounded-r-none disabled:text-ink-3',
            ready && '[--raised:var(--color-success)]',
          )}
        >
          <span className="truncate">{merge.isPending ? 'Merging…' : label}</span>
        </Button>
        {methods.length < 2 ? (
          // One method: no menu, and the reason on hover and focus.
          <Tooltip content={singleMethodReason(methods[0] ?? defaultMethod, methodsKnown)}>
            {(props) => (
              <Button
                {...props}
                variant={ready ? 'primary' : 'secondary'}
                size="sm"
                touchTarget
                aria-label={`Merge method for PR #${String(pullRequest.number)}`}
                aria-disabled="true"
                className={cx(
                  'w-control-sm cursor-default rounded-l-none border-l px-0 text-ink-3',
                  ready ? '[--raised:var(--color-success)] border-l-on-light/25' : 'border-l-line',
                )}
              >
                <Icon name="chevron-down" size={14} />
              </Button>
            )}
          </Tooltip>
        ) : (
          <Menu
            label="Merge method"
            placement="bottom-end"
            value={method}
            items={methods.map((value) => ({ value, label: MERGE_METHOD_LABELS[value] }))}
            onSelect={setChosen}
            className="w-56 max-w-[calc(100vw-2rem)]"
            renderTrigger={(props) => (
              <Button
                {...props}
                variant={ready ? 'primary' : 'secondary'}
                size="sm"
                touchTarget
                aria-label={`Merge method for PR #${String(pullRequest.number)}`}
                disabled={merge.isPending}
                className={cx(
                  'w-control-sm rounded-l-none border-l px-0',
                  ready ? '[--raised:var(--color-success)] border-l-on-light/25' : 'border-l-line',
                )}
              >
                <Icon name="chevron-down" size={14} />
              </Button>
            )}
          />
        )}
      </div>
      {approvals !== null && (
        <p className="m-0 flex items-center gap-1.5 text-secondary text-ink-2">
          <Icon name="check" size={12} className="flex-none text-ink-3" />
          {approvals}
        </p>
      )}
      {blocked !== null && (
        <p id={reasonId} className={NOTE}>
          {blocked}
        </p>
      )}
      {stale && (
        <p role="status" className={NOTE}>
          PR #{String(confirming.number)} changed while you were confirming: it is now at{' '}
          {current.headSha.slice(0, 7)} into {current.baseRef}. Merge again to confirm it.
        </p>
      )}
      {merge.isError && confirming === null && (
        <p role="alert" className="m-0 text-secondary text-red">
          {errorMessage(merge.error)}
        </p>
      )}
      {confirming !== null && (
        <ConfirmDialog
          open={!stale}
          title={`${MERGE_METHOD_LABELS[confirming.method]} PR #${String(confirming.number)}?`}
          description={`${MERGE_METHOD_LABELS[confirming.method]} merges ${confirming.headRef} at ${confirming.headSha.slice(0, 7)} into ${confirming.baseRef}. This cannot be undone.`}
          confirmLabel={MERGE_METHOD_LABELS[confirming.method]}
          pendingLabel="Merging…"
          pending={merge.isPending}
          error={merge.isError ? merge.error : null}
          onClose={() => {
            setConfirming(null);
          }}
          onConfirm={() => {
            merge.mutate(confirming, {
              onSuccess: () => {
                setConfirming(null);
              },
            });
          }}
        />
      )}
    </div>
  );
}

/** What a merge confirmation names: the pull request, its head and base, the method. */
interface MergeTarget {
  number: number;
  headRef: string;
  headSha: string;
  baseRef: string;
  method: MergeMethod;
}

/**
 * What merging the pull request now would do.
 *
 * @param pullRequest - The pull request as the viewer sees it.
 * @param method - The chosen method.
 * @returns The target a confirmation shows and sends.
 */
function mergeTarget(pullRequest: PullRequestDetail, method: MergeMethod): MergeTarget {
  return {
    number: pullRequest.number,
    headRef: pullRequest.head.ref,
    headSha: pullRequest.head.sha,
    baseRef: pullRequest.base.ref,
    method,
  };
}

/**
 * Whether two merge targets would merge the same thing the same way.
 *
 * @param a - One target.
 * @param b - The other.
 * @returns True when every field matches.
 */
function sameTarget(a: MergeTarget, b: MergeTarget): boolean {
  return (
    a.number === b.number &&
    a.headRef === b.headRef &&
    a.headSha === b.headSha &&
    a.baseRef === b.baseRef &&
    a.method === b.method
  );
}

/**
 * Why the merge method menu offers no choice.
 *
 * @param method - The one method offered.
 * @param known - Whether the git host said which methods the repository allows.
 * @returns The tooltip of the method chevron.
 */
function singleMethodReason(method: MergeMethod, known: boolean): string {
  if (!known) {
    return "The git host did not say which merge methods this repository allows: the project's default is used.";
  }
  const names: Readonly<Record<MergeMethod, string>> = {
    squash: 'squash merges',
    merge: 'merge commits',
    rebase: 'rebase merges',
  };
  return `This repository allows only ${names[method]}.`;
}

/**
 * "Request merge" for a reader: a dialog with an optional note, then the
 * pending state while someone who can merge decides.
 *
 * @param props - Session, pull request, the method asked for, why it cannot be asked.
 * @returns The button, its dialog and its state.
 */
function RequestMergeButton({
  session,
  pullRequest,
  method,
  blocked,
}: {
  session: SessionDetail;
  pullRequest: PullRequestDetail;
  method: MergeMethod;
  blocked: string | null;
}) {
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState('');
  const cancelRef = useRef<HTMLButtonElement>(null);
  const refresh = useRefresh(session.id);
  const request = useMutation({
    mutationFn: () =>
      requestMerge(session.id, {
        method,
        expectedHeadSha: pullRequest.head.sha,
        pullRequestNumber: pullRequest.number,
        ...(note.trim() === '' ? {} : { note: note.trim() }),
      }),
    onSuccess: () => {
      setOpen(false);
      setNote('');
      refresh();
    },
  });
  const pending = (session.mergeRequests ?? []).some(
    (candidate) =>
      candidate.state === 'pending' &&
      candidate.pullRequestNumber === pullRequest.number &&
      candidate.headSha === pullRequest.head.sha,
  );
  if (pending) {
    return (
      <div className="flex min-w-0 flex-col gap-1 self-stretch">
        <Button variant="secondary" size="sm" touchTarget icon="pull-request" disabled>
          Merge requested
        </Button>
        <p className={NOTE}>Waiting for someone who can merge.</p>
      </div>
    );
  }
  return (
    <div className="flex min-w-0 flex-col gap-1 self-stretch">
      <Button
        variant="secondary"
        size="sm"
        touchTarget
        icon="pull-request"
        disabled={blocked !== null}
        title={blocked ?? undefined}
        onClick={() => {
          request.reset();
          setOpen(true);
        }}
      >
        Request merge
      </Button>
      <p className={NOTE}>
        {blocked ?? 'You can read this session. Someone who can write in it merges.'}
      </p>
      <Modal
        open={open}
        onClose={() => {
          setOpen(false);
        }}
        title={`Request a merge of PR #${String(pullRequest.number)}?`}
        initialFocusRef={cancelRef}
        className="max-w-[440px]"
        dismissible={!request.isPending}
        showCloseButton={false}
      >
        <form
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            request.mutate();
          }}
        >
          <p className="m-0 text-ink-2">
            The people who can merge are notified. They merge with {MERGE_METHOD_LABELS[method]} or
            decline. The request expires if new commits are pushed.
          </p>
          <Textarea
            label="Note (optional)"
            value={note}
            maxLength={1000}
            onChange={(event) => {
              setNote(event.target.value);
            }}
          />
          {request.isError && (
            <p role="alert" className="m-0 text-secondary text-red">
              {errorMessage(request.error)}
            </p>
          )}
          <div className="flex flex-wrap justify-end gap-2">
            <Button
              ref={cancelRef}
              touchTarget
              variant="secondary"
              disabled={request.isPending}
              onClick={() => {
                setOpen(false);
              }}
            >
              Cancel
            </Button>
            <Button type="submit" touchTarget variant="primary" disabled={request.isPending}>
              {request.isPending ? 'Requesting…' : 'Request merge'}
            </Button>
          </div>
        </form>
      </Modal>
    </div>
  );
}
