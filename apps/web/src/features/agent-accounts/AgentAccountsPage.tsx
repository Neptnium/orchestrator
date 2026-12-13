import {
  AGENT_ACCOUNT_AGENTS,
  type AgentAccount,
  type AgentAccountAgent,
  type AgentAccountsList,
} from '@app/protocol';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useId, useState, type ReactNode } from 'react';
import { ContentPanel } from '../../shell/ContentPanel';
import { TopBar } from '../../shell/TopBar';
import { AgentBadge } from '../../ui/AgentBadge';
import { AGENT_LABELS } from '../../ui/agents';
import { Button } from '../../ui/Button';
import { cx } from '../../ui/cx';
import { IconButton } from '../../ui/IconButton';
import { Pill } from '../../ui/Pill';
import { Spinner } from '../../ui/Spinner';
import { StatusDot } from '../../ui/StatusDot';
import { TONE_TEXT_CLASS } from '../../ui/tone';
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
import { agentAccountsKeys, agentAccountsQuery } from './queries';
import { SettingsNav } from './SettingsNav';
import { SignInPanel } from './SignInPanel';

/**
 * The user settings page "Agent accounts" (`/settings/agent-accounts`), in
 * the settings modal's visual language (SPEC.md "Modal (project
 * settings)"): the sections' navigation on the left, the section on the
 * right with its 20px title. One block per agent: where its sessions take
 * their credential from, the accounts (masked), and the two ways to add one:
 * sign in with the agent's own CLI, or paste a key or token.
 *
 * @returns The page.
 */
export function AgentAccountsPage() {
  return (
    <>
      <TopBar page={{ kind: 'page' }}>
        <h1 className="text-[18px] font-semibold">Settings</h1>
      </TopBar>
      <ContentPanel className="mobile:flex-col">
        <SettingsNav />
        <div className="relative min-h-0 min-w-0 flex-1 overflow-y-auto">
          <div className="flex max-w-[860px] flex-col gap-[18px] px-7 pt-[22px] pb-7 mobile:px-4 mobile:pt-4 mobile:pb-6">
            <div className="flex flex-col gap-1.5">
              <h2 className="m-0 text-[20px]/7 font-semibold">Agent accounts</h2>
              <p className="m-0 text-ink-2">
                The credentials the agents of your sessions use to reach their models. They are
                yours alone: everyone on this server has their own. Each agent’s sessions use its
                default account.
              </p>
            </div>
            <AgentAccountsContent />
          </div>
        </div>
      </ContentPanel>
    </>
  );
}

/**
 * Everything under the title: loading, an error, a server without the
 * routes, or one block per agent.
 *
 * @returns The content.
 */
function AgentAccountsContent() {
  const accounts = useQuery(agentAccountsQuery());
  if (accounts.data !== undefined) {
    return (
      <>
        {AGENT_ACCOUNT_AGENTS.map((agent) => (
          <AgentSection key={agent} agent={agent} list={accounts.data} />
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

/** Props of {@link AgentSection}. */
interface AgentSectionProps {
  agent: AgentAccountAgent;
  list: AgentAccountsList;
}

/**
 * One agent's block.
 *
 * @param props - The agent and the list.
 * @returns The section.
 */
function AgentSection({ agent, list }: AgentSectionProps) {
  const headingId = useId();
  const queryClient = useQueryClient();
  const accounts = list.accounts.filter((account) => account.agent === agent);
  const summary = list.agents.find((entry) => entry.agent === agent);
  const defaultAccount = accounts.find((account) => account.isDefault);
  const source = sourceSentence(agent, summary?.source ?? 'none', defaultAccount);
  const [removing, setRemoving] = useState<AgentAccount | null>(null);
  const remove = useMutation({
    mutationFn: (account: AgentAccount) => removeAgentAccount(account.id),
    onSuccess: async () => {
      setRemoving(null);
      await queryClient.invalidateQueries({ queryKey: agentAccountsKeys.list });
    },
  });
  const makeDefault = useMutation({
    mutationFn: (account: AgentAccount) => setDefaultAgentAccount(agent, account.id),
    onSuccess: (next) => {
      queryClient.setQueryData(agentAccountsKeys.list, next);
    },
  });

  return (
    <section
      aria-labelledby={headingId}
      className="flex flex-col gap-3.5 border-t border-line pt-[18px]"
    >
      <div className="flex items-center gap-2.5">
        <AgentBadge agent={agent} size={22} decorative />
        <h3 id={headingId} className="m-0 text-[16px] font-semibold">
          {AGENT_LABELS[agent]}
        </h3>
      </div>
      <p className={cx('m-0 text-secondary', source.warning ? 'text-orange' : 'text-ink-2')}>
        {source.text}
      </p>
      {accounts.length === 0 ? null : (
        <ul
          aria-label={`${AGENT_LABELS[agent]} accounts`}
          className="m-0 flex list-none flex-col gap-2 p-0"
        >
          {accounts.map((account) => (
            <AccountRow
              key={account.id}
              account={account}
              busy={makeDefault.isPending || remove.isPending}
              onMakeDefault={() => {
                makeDefault.mutate(account);
              }}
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
        <SignInPanel agent={agent} running={list.logins.find((login) => login.agent === agent)} />
        <PasteSecretForm agent={agent} encryptionAvailable={list.encryptionAvailable} />
      </div>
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
    </section>
  );
}

/** Props of {@link AccountRow}. */
interface AccountRowProps {
  account: AgentAccount;
  /** Whether another change is running. */
  busy: boolean;
  onMakeDefault: () => void;
  onRemove: () => void;
}

/**
 * One account: its label, what it is, its masked hint, its status, whether
 * sessions use it, and its actions.
 *
 * @param props - The account and its actions.
 * @returns The row.
 */
function AccountRow({ account, busy, onMakeDefault, onRemove }: AccountRowProps) {
  const look = STATUS_LOOK[account.status];
  const details: ReactNode[] = [KIND_LABELS[account.agent][account.kind]];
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
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex items-center gap-2">
          <h4 className="m-0 truncate text-ui font-medium">{account.label}</h4>
          {account.isDefault ? <Pill>Default</Pill> : null}
        </div>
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
      {account.isDefault || account.status !== 'ready' ? null : (
        <Button touchTarget disabled={busy} onClick={onMakeDefault}>
          Use for sessions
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
