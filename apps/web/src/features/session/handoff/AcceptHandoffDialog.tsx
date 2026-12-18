import {
  AGENT_ACCOUNTS_SETTINGS_PAGE_PATH,
  AGENT_DRIVER_LABELS,
  type AcceptHandoff,
  type HandoffRequest,
} from '@app/protocol';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { errorMessage } from '../../../lib/http';
import { Button } from '../../../ui/Button';
import { Modal } from '../../../ui/Modal';
import { agentAccountsQuery } from '../../agent-accounts/queries';
import { driversQuery } from '../queries';

const FIELD =
  'w-full rounded-control border border-line-raised bg-surface px-3 py-2 text-ui text-ink mobile:min-h-10';

/**
 * Confirms the handoff and selects a connected account and model.
 * @param props - Invitation, project, submission state and callbacks.
 * @returns The recipient's acceptance dialog.
 */
export function AcceptHandoffDialog({
  handoff,
  projectId,
  pending,
  error,
  onClose,
  onAccept,
}: {
  handoff: HandoffRequest;
  projectId: string;
  pending: boolean;
  error: Error | null;
  onClose: () => void;
  onAccept: (input: AcceptHandoff) => void;
}) {
  const [picked, setPicked] = useState<string>();
  const [model, setModel] = useState<string>();
  const { usesServerCredentials } = handoff;
  const accounts = useQuery({ ...agentAccountsQuery(), enabled: !usesServerCredentials });
  const ready = usesServerCredentials
    ? []
    : (accounts.data?.accounts.filter(({ status }) => status === 'ready') ?? []);
  const same = ready.filter(({ agent }) => agent === handoff.driver);
  const account =
    picked === undefined
      ? (same.find(({ isDefault }) => isDefault) ?? same[0])
      : ready.find(({ id }) => id === picked);
  const driver = account?.agent ?? handoff.driver;
  const drivers = useQuery({
    ...driversQuery(projectId, account?.id),
    enabled: account !== undefined,
  });
  const models =
    account === undefined ? [] : (drivers.data?.find(({ id }) => id === driver)?.models ?? []);
  const available =
    usesServerCredentials ||
    driver === 'fake' ||
    (account !== undefined &&
      drivers.data?.some(({ id, available }) => id === driver && available) === true);
  const failure =
    error ??
    (usesServerCredentials ? null : accounts.error) ??
    (account === undefined ? null : drivers.error);
  return (
    <Modal
      open
      onClose={onClose}
      dismissible={!pending}
      title="Accept handoff"
      className="max-w-[420px] [&_[aria-label=Close]]:hidden"
    >
      <form
        className="flex flex-col gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          if (!available || pending) return;
          onAccept({
            handoffId: handoff.handoffId,
            driver,
            ...(account === undefined ? {} : { agentAccountId: account.id }),
            ...(model === undefined ? {} : { model: model || null }),
          });
        }}
      >
        <p className="m-0 text-ui text-ink-2">
          {usesServerCredentials
            ? 'You’ll take ownership and the agent will resume using the organization’s model connection.'
            : 'You’ll take ownership and the agent will resume on your account.'}
        </p>
        {!usesServerCredentials && accounts.isPending && (
          <p role="status" className="m-0 text-secondary text-ink-3">
            Loading your accounts…
          </p>
        )}
        {!usesServerCredentials &&
          accounts.isSuccess &&
          same.length === 0 &&
          handoff.driver !== 'fake' && (
            <p className="m-0 text-secondary text-ink-2">
              You don’t have a connected {AGENT_DRIVER_LABELS[handoff.driver]} account. Choose
              another account or{' '}
              <Link to={AGENT_ACCOUNTS_SETTINGS_PAGE_PATH}>connect one in Settings</Link>.
            </p>
          )}
        {ready.length > 0 && (
          <label className="flex flex-col gap-1.5 text-secondary text-ink-2">
            Agent account
            <select
              className={FIELD}
              value={account?.id ?? ''}
              disabled={pending}
              onChange={(event) => {
                setPicked(event.target.value);
                setModel('');
              }}
            >
              <option value="">Choose an account</option>
              {ready.map((choice) => (
                <option key={choice.id} value={choice.id}>
                  {AGENT_DRIVER_LABELS[choice.agent]} · {choice.label}
                </option>
              ))}
            </select>
          </label>
        )}
        {account !== undefined && drivers.isPending && (
          <p role="status" className="m-0 text-secondary text-ink-3">
            Loading models…
          </p>
        )}
        {models.length > 0 && (
          <label className="flex flex-col gap-1.5 text-secondary text-ink-2">
            Model
            <select
              className={FIELD}
              value={model ?? ''}
              disabled={pending}
              onChange={(event) => {
                setModel(event.target.value);
              }}
            >
              <option value="">
                {model === undefined ? 'Keep current model' : 'Agent default'}
              </option>
              {models.map(({ id, label }) => (
                <option key={id} value={id}>
                  {label}
                </option>
              ))}
            </select>
          </label>
        )}
        {failure !== null && (
          <p role="alert" className="m-0 text-secondary text-red">
            {errorMessage(failure)}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <Button touchTarget disabled={pending} onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" touchTarget disabled={!available || pending}>
            {pending ? 'Accepting…' : 'Accept handoff'}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
