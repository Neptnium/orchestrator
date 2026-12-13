import {
  type AgentAccount,
  type AgentAccountSharing,
  agentAccountUsesGateway,
  SANDBOX_ACCOUNT_SHARING_WARNING,
} from '@app/protocol';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Button } from '../../ui/Button';
import { Modal } from '../../ui/Modal';
import { TextField } from '../../ui/TextField';
import { meQuery } from '../auth/queries';
import { organizationKeys } from '../organizations/access';
import { organizationsApi } from '../organizations/api';
import { Notice } from '../source-control/parts';
import { agentAccountErrorText } from './api';
import { organizationAccountsApi } from './organization-api';
import { accountPolicyQuery, agentAccountsKeys } from './queries';

interface DetailsProps {
  account: AgentAccount;
  organizationId: string;
  organizationOwned: boolean;
  mode: 'rename' | 'share';
  onClose: () => void;
}

/**
 * Edits a managed account's name or membership grants and shows its usage.
 * @param props - Account, organization and requested action.
 * @returns Account management dialog.
 */
export function AccountDetailsDialog(props: DetailsProps) {
  const { account, mode, onClose } = props;
  return (
    <Modal
      open
      onClose={onClose}
      title={mode === 'rename' ? `Rename ${account.label}` : `Share ${account.label}`}
      className="w-full max-w-[520px]"
    >
      {mode === 'rename' ? <RenameForm {...props} /> : <ShareForm {...props} />}
    </Modal>
  );
}

function RenameForm({ account, organizationId, organizationOwned, onClose }: DetailsProps) {
  const client = useQueryClient();
  const [label, setLabel] = useState(account.label);
  const rename = useMutation({
    mutationFn: () =>
      organizationAccountsApi.rename(organizationId, account.id, organizationOwned, label.trim()),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: agentAccountsKeys.all });
      onClose();
    },
  });
  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (label.trim() !== '' && !rename.isPending) rename.mutate();
      }}
    >
      <TextField
        label="Account name"
        value={label}
        maxLength={60}
        onChange={(event) => {
          setLabel(event.target.value);
        }}
      />
      {rename.isError && <Notice tone="error">{agentAccountErrorText(rename.error)}</Notice>}
      <Button type="submit" variant="primary" disabled={rename.isPending || label.trim() === ''}>
        Save name
      </Button>
    </form>
  );
}

function ShareForm({ account, organizationId, organizationOwned, onClose }: DetailsProps) {
  const client = useQueryClient();
  const { data: user } = useQuery(meQuery());
  const members = useQuery({
    queryKey: organizationKeys.members(organizationId),
    queryFn: ({ signal }) => organizationsApi.members(organizationId, signal),
  });
  const shares = useQuery({
    queryKey: [...agentAccountsKeys.all, organizationId, account.id, 'sharing'],
    queryFn: ({ signal }) =>
      organizationAccountsApi.sharing(organizationId, account.id, organizationOwned, signal),
  });
  const usage = useQuery({
    queryKey: [...agentAccountsKeys.all, organizationId, account.id, 'usage'],
    queryFn: ({ signal }) =>
      organizationAccountsApi.usage(organizationId, account.id, organizationOwned, signal),
  });
  const policy = useQuery(accountPolicyQuery(organizationId));
  const [draft, setDraft] = useState<AgentAccountSharing>();
  const current = draft ?? shares.data;
  const edit = useMutation({
    mutationFn: (access: AgentAccountSharing) =>
      organizationAccountsApi.setSharing(organizationId, account.id, organizationOwned, access),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: agentAccountsKeys.all });
      onClose();
    },
  });
  const sandboxCredential = !agentAccountUsesGateway(account);
  const canGrant = !sandboxCredential || policy.data?.allowSandboxSharing === true;
  const error = edit.error ?? shares.error ?? members.error ?? policy.error;
  return (
    <div className="flex flex-col gap-4">
      {sandboxCredential &&
        (canGrant ? (
          <Notice tone="warning">
            {account.kind === 'api_key'
              ? 'People who use this account have root in their sandbox and can copy its API key. Revoking access cannot recover a copy.'
              : SANDBOX_ACCOUNT_SHARING_WARNING}
          </Notice>
        ) : (
          <Notice tone="info">
            Sandbox credential sharing is disabled in this organization. You can revoke existing
            access.
          </Notice>
        ))}
      {current === undefined || members.data === undefined ? (
        error === null && <span className="text-secondary text-ink-2">Loading access…</span>
      ) : (
        <fieldset className="flex flex-col gap-2 border-0 p-0" disabled={edit.isPending}>
          <legend className="mb-2 text-secondary font-medium text-ink-2">
            Who can use this account
          </legend>
          {organizationOwned && (
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={current.everyone}
                disabled={!canGrant && !current.everyone}
                onChange={(event) => {
                  setDraft({ ...current, everyone: event.target.checked });
                }}
              />
              Everyone in the organization
            </label>
          )}
          {members.data
            .filter(({ userId }) => organizationOwned || userId !== user?.id)
            .map((member) => {
              const checked = current.memberIds.includes(member.userId);
              return (
                <label key={member.userId} className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={current.everyone || (!canGrant && !checked)}
                    onChange={() => {
                      setDraft({
                        ...current,
                        memberIds: checked
                          ? current.memberIds.filter((id) => id !== member.userId)
                          : [...current.memberIds, member.userId],
                      });
                    }}
                  />
                  {member.email}
                </label>
              );
            })}
        </fieldset>
      )}
      <section className="flex flex-col gap-2 border-t border-line pt-3" aria-label="Account usage">
        <h3 className="m-0 text-ui font-medium">Usage by member</h3>
        {usage.isError && <Notice tone="error">{agentAccountErrorText(usage.error)}</Notice>}
        {usage.data?.length === 0 && (
          <p className="m-0 text-secondary text-ink-2">No usage recorded.</p>
        )}
        {usage.data?.map((row) => (
          <p key={row.userId} className="m-0 text-secondary text-ink-2">
            {row.email} · {row.turns.toLocaleString()} turns · {row.inputTokens.toLocaleString()}{' '}
            input / {row.outputTokens.toLocaleString()} output tokens
          </p>
        ))}
      </section>
      {error !== null && <Notice tone="error">{agentAccountErrorText(error)}</Notice>}
      <Button
        variant="primary"
        disabled={draft === undefined || edit.isPending}
        onClick={() => {
          if (draft !== undefined) edit.mutate(draft);
        }}
      >
        Save sharing
      </Button>
    </div>
  );
}
