import { type AcceptHandoff, type Me } from '@app/protocol';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { errorMessage } from '../../../lib/http';
import { Button } from '../../../ui/Button';
import { Icon } from '../../../ui/Icon';
import { sessionHandoffApi } from '../api';
import { sessionKeys } from '../queries';
import { AcceptHandoffDialog } from './AcceptHandoffDialog';
import { handoffKey, handoffQuery } from './query';

/**
 * Shows the current handoff and the actions available to its participants.
 * @param props - Session scope, viewer and newest handoff event sequence.
 * @returns The invitation banner, or nothing without an active handoff.
 */
export function HandoffBanner({
  sessionId,
  projectId,
  viewer,
  transitionSeq,
}: {
  sessionId: string;
  projectId: string;
  viewer: Me | undefined;
  transitionSeq: number | undefined;
}) {
  const client = useQueryClient();
  const query = useQuery(handoffQuery(sessionId));
  const [dialog, setDialog] = useState<string | null>(null);
  const handoff = query.data;
  useEffect(() => {
    if (transitionSeq === undefined) return;
    void client.invalidateQueries({ queryKey: handoffKey(sessionId) });
    void client.invalidateQueries({ queryKey: sessionKeys.session(sessionId) });
  }, [transitionSeq, sessionId, client]);
  const resolve = useMutation({
    mutationFn: ({
      action,
      input,
    }: {
      action: 'accept' | 'decline' | 'cancel';
      input: AcceptHandoff;
    }) => sessionHandoffApi.resolve(sessionId, action, input),
    onSuccess: (next) => {
      client.setQueryData(handoffKey(sessionId), next.ready ? null : next);
      void client.invalidateQueries({ queryKey: sessionKeys.session(sessionId) });
      void client.invalidateQueries({ queryKey: sessionKeys.sessions });
      setDialog(null);
    },
  });
  if (handoff == null) return null;
  const recipient = viewer?.id === handoff.toUserId;
  const sender = viewer?.id === handoff.fromUserId || viewer?.currentOrganization?.role === 'owner';
  const waiting = handoff.state === 'pending';
  const retrying = handoff.state === 'accepted' && handoff.error !== null && recipient;
  const accepting = (waiting || retrying) && recipient && dialog === handoff.handoffId;
  const title = waiting ? (
    recipient ? (
      <>
        <span
          title={handoff.fromEmail}
          className="mobile:inline-block mobile:max-w-full mobile:truncate mobile:align-bottom"
        >
          {handoff.fromEmail}
        </span>
        {' invited you to take over'}
      </>
    ) : (
      `Waiting for ${handoff.toEmail} to accept`
    )
  ) : handoff.state === 'accepted' ? (
    'Switching session accounts'
  ) : (
    'Resuming the session'
  );
  return (
    <section aria-label="Session handoff" className="w-full px-7 pt-3 mobile:px-4">
      <div className="mx-auto flex max-w-chat flex-wrap items-center gap-x-3 gap-y-2 rounded-control border border-line bg-surface px-3 py-2">
        <Icon name="arrow-right" size={16} className="shrink-0 text-ink-3" />
        <div className="min-w-0 flex-1">
          <p role="status" className="m-0 text-ui break-words text-ink">
            {title}
          </p>
          <p className="m-0 text-secondary text-ink-3">
            {waiting && !handoff.paused ? 'Pausing the agent…' : 'Prompts are paused.'}
          </p>
        </div>
        {waiting && (recipient || sender) && (
          <div className="flex flex-wrap gap-1 mobile:basis-full mobile:justify-end">
            {recipient && (
              <>
                <Button
                  touchTarget
                  disabled={resolve.isPending}
                  onClick={() => {
                    resolve.mutate({ action: 'decline', input: { handoffId: handoff.handoffId } });
                  }}
                >
                  Decline
                </Button>
                <Button
                  touchTarget
                  variant="primary"
                  disabled={!handoff.paused || resolve.isPending}
                  onClick={() => {
                    resolve.reset();
                    setDialog(handoff.handoffId);
                  }}
                >
                  Accept
                </Button>
              </>
            )}
            {sender && (
              <Button
                touchTarget
                disabled={resolve.isPending}
                onClick={() => {
                  resolve.mutate({ action: 'cancel', input: { handoffId: handoff.handoffId } });
                }}
              >
                Cancel handoff
              </Button>
            )}
          </div>
        )}
        {waiting && handoff.note !== null && (
          <p className="m-0 max-h-32 basis-full overflow-auto text-ui break-words whitespace-pre-wrap text-ink-2">
            {handoff.note}
          </p>
        )}
        {!accepting && resolve.error !== null && (
          <p role="alert" className="m-0 basis-full text-secondary text-red">
            {errorMessage(resolve.error)}
          </p>
        )}
      </div>
      {accepting && (
        <AcceptHandoffDialog
          handoff={handoff}
          projectId={projectId}
          pending={resolve.isPending}
          error={resolve.error}
          onClose={() => {
            resolve.reset();
            setDialog(null);
          }}
          onAccept={(input) => {
            resolve.mutate({ action: 'accept', input });
          }}
        />
      )}
      {handoff.error !== null && (
        <p role="alert" className="m-0 basis-full text-secondary text-red">
          {handoff.error}
        </p>
      )}
      {retrying && (
        <Button
          touchTarget
          onClick={() => {
            resolve.reset();
            setDialog(handoff.handoffId);
          }}
        >
          Retry account switch
        </Button>
      )}
    </section>
  );
}
