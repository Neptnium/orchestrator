import type { AuthorizationActor } from '@app/protocol';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { AgentBadge } from '../../ui/AgentBadge';
import { AGENT_LABELS, type AgentKind } from '../../ui/agents';
import { Button } from '../../ui/Button';
import { Icon } from '../../ui/Icon';
import { Pill } from '../../ui/Pill';
import { organizationAccountsApi } from '../agent-accounts/organization-api';
import { organizationAccountsQuery } from '../agent-accounts/queries';
import { actionReason } from '../organizations/access';
import { organizationErrorText } from '../organizations/api';
import { ConfirmDialog } from '../project-settings/ConfirmDialog';
import { fetchRepositoryGrants, revokeRepositoryGrant } from '../source-control/api';

/** A non-human identity the organization holds: a provider key or a repository grant. */
export interface AgentIdentity {
  key: string;
  kind: 'provider-key' | 'repository-grant';
  /** Agent of a provider key, for its badge. */
  agent: AgentKind | null;
  /** What it is: `<agent> · <label>` or the source-control identity. */
  title: string;
  /** What it reaches, in mono. */
  scope: string;
  /** A grant whose connection identity changed: it covers nothing. */
  stale: boolean;
  /** Revocation, or null when the caller may not revoke it. */
  revoke: (() => Promise<void>) | null;
  /** The confirmation's consequence. */
  consequence: string;
}

const KIND_LABELS: Record<string, string> = {
  api_key: 'API key',
  oauth_token: 'Subscription token',
  cli_login: 'CLI sign-in',
};

/**
 * Lists the organization's non-human identities the caller may read: the
 * organization-owned agent accounts (provider keys) and the repository
 * grants of the source-control connections.
 *
 * @param organizationId - Organization in scope.
 * @param actor - The caller's role and instance privilege.
 * @returns The identities, whether any list is loading, and the first error.
 */
export function useAgentIdentities(organizationId: string, actor: AuthorizationActor) {
  const readKeys = actionReason(actor, 'agent_accounts.read_managed') === null;
  const manageKeys = actionReason(actor, 'agent_accounts.manage') === null;
  const readGrants = actionReason(actor, 'repository_grants.read') === null;
  const manageGrants = actionReason(actor, 'repository_grants.manage') === null;
  const keys = useQuery({ ...organizationAccountsQuery(organizationId), enabled: readKeys });
  const grants = useQuery({
    queryKey: ['repository-grants', organizationId] as const,
    queryFn: ({ signal }) => fetchRepositoryGrants(organizationId, signal),
    enabled: readGrants,
  });
  const identities: AgentIdentity[] = [
    ...(keys.data?.accounts ?? []).map((account): AgentIdentity => {
      const agent = account.agent in AGENT_LABELS ? (account.agent as AgentKind) : null;
      return {
        key: `key:${account.id}`,
        kind: 'provider-key',
        agent,
        title: `${agent === null ? account.agent : AGENT_LABELS[agent]} · ${account.label}`,
        scope: `${KIND_LABELS[account.kind] ?? account.kind}${account.hint === null ? '' : ` ${account.hint}`}`,
        stale: false,
        revoke: manageKeys
          ? () => organizationAccountsApi.remove(organizationId, account.id)
          : null,
        consequence: 'Sessions that use this organization account lose access to it.',
      };
    }),
    ...(grants.data ?? []).map((grant): AgentIdentity => ({
      key: `grant:${grant.id}`,
      kind: 'repository-grant',
      agent: null,
      title: grant.connectionIdentity,
      scope: grant.pattern,
      stale: grant.stale,
      revoke: manageGrants ? () => revokeRepositoryGrant(grant.id) : null,
      consequence: 'New sessions can no longer use these repositories through this connection.',
    })),
  ];
  const loading = (readKeys && keys.isPending) || (readGrants && grants.isPending);
  const error = keys.error ?? grants.error;
  return {
    identities,
    loading,
    error,
    readable: readKeys || readGrants,
    refetch: () => {
      void keys.refetch();
      void grants.refetch();
    },
  };
}

/**
 * One identity row: badge, title, mono scope and a red outlined Revoke.
 *
 * @param props - The identity and the revoke request.
 * @returns The row.
 */
export function IdentityRow({
  identity,
  onRevoke,
}: {
  identity: AgentIdentity;
  onRevoke: (identity: AgentIdentity) => void;
}) {
  return (
    <li className="flex min-h-11 items-center gap-3 border-b border-line py-1.5 last:border-b-0 mobile:flex-wrap">
      {identity.agent === null ? (
        <span className="inline-flex size-[18px] shrink-0 items-center justify-center text-ink-2">
          <Icon name={identity.kind === 'repository-grant' ? 'branch' : 'key'} size={14} />
        </span>
      ) : (
        <AgentBadge agent={identity.agent} decorative />
      )}
      <span className="min-w-0 flex-1 truncate">{identity.title}</span>
      {identity.stale && <Pill>Stale</Pill>}
      <span className="mono min-w-0 truncate text-mono text-ink-3 mobile:order-last mobile:basis-full mobile:pl-[30px]">
        {identity.scope}
      </span>
      {identity.revoke !== null && (
        <Button
          size="sm"
          touchTarget
          className="border! border-red/60 text-red! hover:bg-red/10"
          aria-label={`Revoke ${identity.title}`}
          onClick={() => {
            onRevoke(identity);
          }}
        >
          Revoke
        </Button>
      )}
    </li>
  );
}

/**
 * Confirms and runs an identity's revocation, then refreshes the lists.
 *
 * @returns The request handler and the dialog to render.
 */
export function useRevokeIdentity() {
  const client = useQueryClient();
  const [target, setTarget] = useState<AgentIdentity | null>(null);
  const [notice, setNotice] = useState('');
  const revoke = useMutation({
    mutationFn: async (identity: AgentIdentity) => {
      if (identity.revoke === null) return;
      await identity.revoke();
    },
    onSuccess: (_result, identity) => {
      setTarget(null);
      setNotice(`${identity.title} revoked.`);
    },
    onSettled: () =>
      Promise.all([
        client.invalidateQueries({ queryKey: ['agent-accounts'] }),
        client.invalidateQueries({ queryKey: ['repository-grants'] }),
      ]),
  });
  const request = (identity: AgentIdentity) => {
    revoke.reset();
    setNotice('');
    setTarget(identity);
  };
  const dialog = (
    <>
      <p role="status" className="sr-only">
        {notice}
      </p>
      <ConfirmDialog
        open={target !== null}
        title={`Revoke ${target?.title ?? 'this identity'}?`}
        description={target?.consequence ?? ''}
        confirmLabel="Revoke"
        destructive
        pendingLabel="Revoking…"
        pending={revoke.isPending}
        error={revoke.isError ? new Error(organizationErrorText(revoke.error)) : null}
        onConfirm={() => {
          if (target !== null) revoke.mutate(target);
        }}
        onClose={() => {
          setTarget(null);
        }}
      />
    </>
  );
  return { request, dialog };
}
