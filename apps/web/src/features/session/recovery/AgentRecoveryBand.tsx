import type { AgentDriverId, AgentRecovery, SessionDetail, SessionEvent } from '@app/protocol';
import { useRef, useState } from 'react';
import { errorMessage } from '../../../lib/http';
import { AgentBadge } from '../../../ui/AgentBadge';
import { Button } from '../../../ui/Button';
import { IconButton } from '../../../ui/IconButton';
import { Modal } from '../../../ui/Modal';
import { SignInPanel } from '../../agent-accounts/SignInPanel';
import { failedAuthTurn, useAgentRecovery } from './use-agent-recovery';

interface BandProps {
  sessionId: string;
  driver: AgentDriverId;
  events: readonly SessionEvent[];
}

/**
 * Mounts recovery controls above the composer for the latest denied turn.
 * @param props - Session and ordered event log.
 * @returns The recovery band, when the turn requires sign-in.
 */
export function AgentRecoveryBand({
  session,
  events,
}: {
  session: SessionDetail | undefined;
  events: readonly SessionEvent[];
}) {
  if (session === undefined) return null;
  const { id: sessionId, driver } = session;
  const turnId = failedAuthTurn(events);
  if (turnId === null) return null;
  const dismissalKey = `agent-recovery:${sessionId}:${turnId}`;
  return <FailedTurnBand key={dismissalKey} {...{ sessionId, driver, turnId, dismissalKey }} />;
}

function FailedTurnBand({
  sessionId,
  driver,
  turnId,
  dismissalKey,
}: Omit<BandProps, 'events'> & { turnId: string; dismissalKey: string }) {
  const [dismissed, setDismissed] = useState(() => sessionStorage.getItem(dismissalKey) === '1');
  return dismissed ? null : (
    <RecoveryActions
      sessionId={sessionId}
      turnId={turnId}
      driver={driver}
      onDismiss={() => {
        sessionStorage.setItem(dismissalKey, '1');
        setDismissed(true);
      }}
    />
  );
}

function RecoveryActions({
  sessionId,
  turnId,
  driver,
  onDismiss,
}: Omit<BandProps, 'events'> & { turnId: string; onDismiss: () => void }) {
  const { status, retry } = useAgentRecovery(sessionId, turnId);
  const retrying = useRef(false);
  const [signIn, setSignIn] = useState<NonNullable<AgentRecovery>['signIn']>(null);
  const account = status.data;
  if (account === null) return null;
  const sent = retry.isSuccess || account?.retryCommandId != null;
  const shouldRetry = account?.connected === true && account.canRetry && !sent;
  const canSignIn = account?.signIn != null && !account.connected;
  const title =
    account === undefined
      ? status.isError
        ? 'Could not check the agent account'
        : 'Checking the agent account…'
      : sent
        ? 'Retry queued'
        : account.connected
          ? `${account.label} reconnected`
          : canSignIn
            ? `${account.label} needs to reconnect`
            : `Ask ${account.ownerName ?? 'the account owner'} to reconnect ${account.label}`;
  return (
    <div
      data-testid="agent-recovery-band"
      className="mx-3 mb-1 flex min-h-10 min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1 px-2 py-1 text-ui mobile:mx-0"
    >
      <AgentBadge agent={driver} decorative />
      <p role="status" className="m-0 min-w-36 flex-1 wrap-anywhere">
        {title}
      </p>
      {shouldRetry || canSignIn ? (
        <Button
          variant="primary"
          touchTarget
          disabled={retry.isPending}
          onClick={() => {
            if (canSignIn) {
              setSignIn(account.signIn);
            } else if (!retrying.current) {
              retrying.current = true;
              retry.mutate(undefined, {
                onError: () => {
                  retrying.current = false;
                },
              });
            }
          }}
        >
          {shouldRetry ? (retry.isPending ? 'Retrying…' : 'Retry') : 'Sign in again'}
        </Button>
      ) : null}
      <IconButton
        icon="x"
        iconSize={14}
        label="Dismiss account recovery"
        className="mobile:min-h-10 mobile:min-w-10"
        onClick={onDismiss}
      />
      {retry.isError ? (
        <p role="alert" className="m-0 w-full wrap-anywhere text-red">
          {errorMessage(retry.error)}
        </p>
      ) : null}
      {signIn === null ? null : (
        <Modal
          open
          title={`Reconnect ${account?.label ?? 'agent account'}`}
          className="w-full max-w-[520px]"
          onClose={() => {
            setSignIn(null);
            void status.refetch();
          }}
        >
          <SignInPanel
            agent={signIn.agent}
            accountId={signIn.accountId}
            organizationId={signIn.organizationId ?? undefined}
            running={undefined}
          />
        </Modal>
      )}
    </div>
  );
}
