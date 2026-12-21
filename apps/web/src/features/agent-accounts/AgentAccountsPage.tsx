import { ModelRefreshButton } from './ModelRefreshButton';
import { InstanceSettingsLayout } from '../instance-settings/InstanceSettingsLayout';
import { SettingsGroup } from '../instance-settings/SettingsGroup';
import { SettingsRow } from '../../ui/SettingsRow';
import { AgentBadge } from '../../ui/AgentBadge';
import {
  AGENT_ACCOUNT_AGENTS,
  AgentLoginAgentSchema,
  type AgentAccount,
  type AgentAccountAgent,
  type AgentAccountsList,
} from '@app/protocol';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type ReactNode } from 'react';
import { AGENT_LABELS } from '../../ui/agents';
import { Button } from '../../ui/Button';
import { cx } from '../../ui/cx';
import { IconButton } from '../../ui/IconButton';
import { Pill } from '../../ui/Pill';
import { Spinner } from '../../ui/Spinner';
import { StatusDot } from '../../ui/StatusDot';
import { TONE_TEXT_CLASS } from '../../ui/tone';
import { Modal } from '../../ui/Modal';
import { Toggle } from '../../ui/Toggle';
import { meQuery } from '../auth/queries';
import { AccountPicker } from './AccountPicker';
import { AccountDetailsDialog } from './AccountDetailsDialog';
import { organizationAccountsApi } from './organization-api';
import { ConfirmDialog } from '../project-settings/ConfirmDialog';
import { Notice } from '../source-control/parts';
import {
  agentAccountErrorText,
  isMissingRoute,
  MISSING_ROUTES_TEXT,
  removeAgentAccount,
  setDefaultAgentAccount,
} from './api';
import { KIND_LABELS, removalDescription, sourceSentence, STATUS_LOOK } from './format';
import { PasteSecretForm } from './PasteSecretForm';
import {
  accountOptionsQuery,
  accountPolicyQuery,
  agentAccountsKeys,
  refreshAgentAccounts,
  agentAccountsQuery,
  organizationAccountsQuery,
} from './queries';
import { SignInPanel } from './SignInPanel';

/**
 * The user settings page "Agent accounts" (`/settings/agent-accounts`), in
 * the settings modal's visual language (SPEC.md "Modal (project
 * settings)"): the sections' navigation on the left, the section on the
 * right with its 20px title. One block per agent: where its sessions take
 * their credential from, the accounts and their sign-in identities, and the two ways to add one:
 * sign in with the agent's own CLI, or paste a key or token.
 *
 * @returns The page.
 */
export function AgentAccountsPage() {
  return (
    <InstanceSettingsLayout
      title="Agent accounts"
      description="Manage your API keys and sign-ins. Choose defaults by agent and model provider."
    >
      <AgentAccountsContent />
    </InstanceSettingsLayout>
  );
}

/**
 * Everything under the title: loading, an error, a server without the
 * routes, or one block per agent.
 *
 * @returns The content.
 */
function AgentAccountsContent() {
  const { data: user } = useQuery(meQuery());
  const accounts = useQuery(agentAccountsQuery());
  if (accounts.data !== undefined) {
    return (
      <>
        {AGENT_ACCOUNT_AGENTS.map((agent) => (
          <AgentSection
            key={agent}
            agent={agent}
            list={accounts.data}
            organizationId={user?.currentOrganization?.id}
          />
        ))}
      </>
    );
  }
  if (accounts.isError) {
    return isMissingRoute(accounts.error) ? (
      <Notice tone="info">{MISSING_ROUTES_TEXT}</Notice>
    ) : (
      <Notice tone="error">{agentAccountErrorText(accounts.error)}</Notice>
    );
  }
  return (
    <div className="flex items-center gap-2 text-ink-2">
      <Spinner label="Loading agent accounts" />
      Loading…
    </div>
  );
}

/**
 * Account management section for an organization administrator.
 * @param props - Organization scope.
 * @returns Grouped organization accounts and the sandbox credential sharing policy.
 */
export function OrganizationAgentAccounts({ organizationId }: { organizationId: string }) {
  const client = useQueryClient();
  const accounts = useQuery(organizationAccountsQuery(organizationId));
  const policy = useQuery(accountPolicyQuery(organizationId));
  const changePolicy = useMutation({
    mutationFn: (allowSandboxSharing: boolean) =>
      organizationAccountsApi.setPolicy(organizationId, { allowSandboxSharing }),
    onSuccess: () => refreshAgentAccounts(client),
  });
  const error = accounts.error ?? policy.error ?? changePolicy.error;
  return (
    <section aria-label="Organization agent accounts" className="flex flex-col gap-4">
      <h2 className="m-0 text-[18px] font-semibold">Agent accounts</h2>
      {policy.data !== undefined && (
        <div className="flex items-center justify-between gap-3">
          <span>Allow shared credentials in member sandboxes</span>
          <Toggle
            label="Allow sandbox credential sharing"
            checked={policy.data.allowSandboxSharing}
            onCheckedChange={(checked) => {
              if (!changePolicy.isPending) changePolicy.mutate(checked);
            }}
          />
        </div>
      )}
      {error !== null && <Notice tone="error">{agentAccountErrorText(error)}</Notice>}
      {accounts.data !== undefined &&
        AGENT_ACCOUNT_AGENTS.map((agent) => (
          <AgentSection
            key={agent}
            agent={agent}
            list={accounts.data}
            organizationId={organizationId}
            organizationOwned
          />
        ))}
    </section>
  );
}

/** Props of {@link AgentSection}. */
interface AgentSectionProps {
  agent: AgentAccountAgent;
  list: AgentAccountsList;
  organizationId?: string | undefined;
  organizationOwned?: boolean;
}

/**
 * One agent's block.
 *
 * @param props - The agent and the list.
 * @returns The section.
 */
function AgentSection({
  agent,
  list,
  organizationId,
  organizationOwned = false,
}: AgentSectionProps) {
  const loginAgent = AgentLoginAgentSchema.safeParse(agent).data;
  const queryClient = useQueryClient();
  const accounts = list.accounts.filter((account) => account.agent === agent);
  const summary = list.agents.find((entry) => entry.agent === agent);
  const defaultAccount = accounts.find((account) => account.isDefault);
  const source = sourceSentence(agent, summary?.source ?? 'none', defaultAccount);
  const [removing, setRemoving] = useState<AgentAccount | null>(null);
  const [editing, setEditing] = useState<{ account: AgentAccount; mode: 'rename' | 'share' }>();
  const [signingIn, setSigningIn] = useState<AgentAccount>();
  const { data: options } = useQuery(
    accountOptionsQuery(organizationOwned ? undefined : organizationId),
  );
  const orgManagementId = organizationOwned ? organizationId : undefined;
  const active = list.logins.filter((login) => login.agent === agent);
  const alternateDefault = options?.accounts.some(
    (account) => account.agent === agent && account.source !== 'personal',
  );
  const remove = useMutation({
    mutationFn: (account: AgentAccount) =>
      orgManagementId === undefined
        ? removeAgentAccount(account.id)
        : organizationAccountsApi.remove(orgManagementId, account.id),
    onSuccess: async () => {
      setRemoving(null);
      await refreshAgentAccounts(queryClient);
    },
  });
  const makeDefault = useMutation({
    mutationFn: (accountId: string | null) =>
      organizationId === undefined
        ? setDefaultAgentAccount(agent, accountId)
        : organizationAccountsApi.default(organizationId, { agent, accountId }),
    onSuccess: (next) => {
      queryClient.setQueryData(agentAccountsKeys.list, next);
      void refreshAgentAccounts(queryClient);
    },
  });

  return (
    <SettingsGroup title={AGENT_LABELS[agent]} className="flex flex-col gap-3.5 py-3.5">
      {!organizationOwned && source.warning && (
        <p className="m-0 text-secondary text-orange">{source.text}</p>
      )}
      {!organizationOwned && (
        <SettingsRow
          label="Default account"
          description={source.warning ? undefined : source.text}
          className="flex-wrap"
          control={() =>
            alternateDefault ? (
              <AccountPicker
                driver={agent}
                organizationId={organizationId}
                onChange={(id) => {
                  makeDefault.mutate(id ?? null);
                }}
                label="Default account"
                disabled={makeDefault.isPending}
              />
            ) : null
          }
        />
      )}
      {accounts.length === 0 ? null : (
        <ul
          aria-label={`${AGENT_LABELS[agent]} accounts`}
          className="m-0 flex list-none flex-col gap-2 p-0"
        >
          {accounts.map((account) => (
            <AccountRow
              key={account.id}
              account={account}
              organizationId={organizationId}
              busy={makeDefault.isPending || remove.isPending}
              onMakeDefault={
                organizationOwned
                  ? undefined
                  : () => {
                      makeDefault.mutate(account.id);
                    }
              }
              onRename={
                organizationId === undefined
                  ? undefined
                  : () => {
                      setEditing({ account, mode: 'rename' });
                    }
              }
              onShare={
                organizationId === undefined
                  ? undefined
                  : () => {
                      setEditing({ account, mode: 'share' });
                    }
              }
              onSignIn={
                account.kind === 'cli_login'
                  ? () => {
                      setSigningIn(account);
                    }
                  : undefined
              }
              onRemove={() => {
                remove.reset();
                setRemoving(account);
              }}
            />
          ))}
        </ul>
      )}
      {makeDefault.isError ? (
        <Notice tone="error">{agentAccountErrorText(makeDefault.error)}</Notice>
      ) : null}
      <div className="grid grid-cols-2 gap-3 mobile:grid-cols-1">
        {loginAgent === undefined ? null : (
          <SignInPanel agent={loginAgent} running={active[0]} organizationId={orgManagementId} />
        )}
        <PasteSecretForm
          agent={agent}
          encryptionAvailable={list.encryptionAvailable}
          organizationId={orgManagementId}
        />
        {loginAgent !== undefined &&
          active
            .slice(1)
            .map((login) => (
              <SignInPanel
                key={login.id}
                agent={loginAgent}
                running={login}
                organizationId={orgManagementId}
              />
            ))}
      </div>
      {editing !== undefined && organizationId !== undefined && (
        <AccountDetailsDialog
          {...editing}
          organizationId={organizationId}
          organizationOwned={organizationOwned}
          onClose={() => {
            setEditing(undefined);
          }}
        />
      )}
      {signingIn !== undefined && loginAgent !== undefined && (
        <Modal
          open
          onClose={() => {
            setSigningIn(undefined);
          }}
          title={signingIn.label}
          className="w-full max-w-[520px]"
        >
          <SignInPanel
            agent={loginAgent}
            accountId={signingIn.id}
            organizationId={orgManagementId}
            running={active.find((login) => login.accountId === signingIn.id)}
          />
        </Modal>
      )}
      <ConfirmDialog
        open={removing !== null}
        title={`Remove ${removing?.label ?? 'this account'}?`}
        description={removing === null ? '' : removalDescription(removing)}
        confirmLabel="Remove"
        pendingLabel="Removing…"
        destructive
        pending={remove.isPending}
        error={remove.isError ? new Error(agentAccountErrorText(remove.error)) : null}
        onConfirm={() => {
          if (removing !== null) remove.mutate(removing);
        }}
        onClose={() => {
          setRemoving(null);
        }}
      />
    </SettingsGroup>
  );
}

/** Props of {@link AccountRow}. */
interface AccountRowProps {
  account: AgentAccount;
  organizationId?: string;
  /** Whether another change is running. */
  busy: boolean;
  onMakeDefault: (() => void) | undefined;
  onRename: (() => void) | undefined;
  onShare: (() => void) | undefined;
  onSignIn: (() => void) | undefined;
  onRemove: () => void;
}

/**
 * One account: its label, sign-in identity or masked hint, type, status, whether
 * sessions use it, and its actions.
 *
 * @param props - The account and its actions.
 * @returns The row.
 */
function AccountRow({
  account,
  organizationId,
  busy,
  onMakeDefault,
  onRemove,
  onRename,
  onShare,
  onSignIn,
}: AccountRowProps) {
  const look = STATUS_LOOK[account.status];
  const details: ReactNode[] = [
    account.provider === 'anthropic'
      ? 'Anthropic API key'
      : account.provider === 'openai'
        ? 'OpenAI API key'
        : KIND_LABELS[account.agent][account.kind],
  ];
  if (account.hint !== null) {
    details.push(
      <code
        key="hint"
        className="mono rounded-chip bg-code-bg px-1.5 py-px text-mono text-code-ink"
      >
        {account.hint}
      </code>,
    );
  }
  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-card border border-line px-4 py-3">
      <AgentBadge agent={account.agent} size={22} />
      <div className="flex min-w-0 flex-1 flex-col gap-1 mobile:basis-[calc(100%-34px)]">
        <div className="flex items-center gap-2">
          <h4 className="m-0 truncate text-ui font-medium">{account.label}</h4>
          {account.isDefault ? <Pill>Default</Pill> : null}
        </div>
        {account.kind === 'cli_login' && account.email !== undefined && (
          <p className="m-0 truncate text-secondary text-ink-3" title={account.email}>
            {account.email}
          </p>
        )}
        <div className="flex flex-wrap items-center gap-2 text-secondary text-ink-3">
          {details.map((detail, index) => (
            <span key={index} className="inline-flex items-center">
              {detail}
            </span>
          ))}
          <span className={cx('inline-flex items-center gap-1.5', TONE_TEXT_CLASS[look.tone])}>
            <StatusDot tone={look.tone} />
            {look.label}
          </span>
        </div>
        {account.status === 'unreadable' ? (
          <p className="m-0 text-secondary text-ink-3">
            It was stored with an encryption key this server no longer has: paste it again.
          </p>
        ) : null}
      </div>
      <ModelRefreshButton
        accountId={account.id}
        organizationId={organizationId}
        label={account.label}
        fetchedAt={account.modelsFetchedAt}
        disabled={busy}
      />
      {onMakeDefault === undefined || account.isDefault || account.status !== 'ready' ? null : (
        <Button touchTarget disabled={busy} onClick={onMakeDefault}>
          Use for sessions
        </Button>
      )}
      {onSignIn !== undefined && (
        <Button disabled={busy} onClick={onSignIn}>
          Sign in again
        </Button>
      )}
      {onRename !== undefined && (
        <Button disabled={busy} onClick={onRename}>
          Rename
        </Button>
      )}
      {onShare !== undefined && (
        <Button disabled={busy} onClick={onShare}>
          Share
        </Button>
      )}
      <IconButton
        icon="trash"
        label={`Remove ${account.label}`}
        size={28}
        iconSize={14}
        muted
        disabled={busy}
        onClick={onRemove}
        className="mobile:size-10!"
      />
    </li>
  );
}
