import type { AuthorizationActor, OrganizationMemberView } from '@app/protocol';
import { Link } from '@tanstack/react-router';
import type { ReactNode } from 'react';
import { Button } from '../../ui/Button';
import { Icon } from '../../ui/Icon';
import { actionReason } from '../organizations/access';
import { OrganizationListState } from '../organizations/fields';
import { IdentityRow, useAgentIdentities, useRevokeIdentity } from './identities';
import { MemberAvatar } from './MemberAvatar';
import { memberName } from './member-table-model';

/** Rows the summary card shows before "View all". */
const CARD_ROWS = 3;

/**
 * The "Agent identities" card under the member table: the first
 * organization identities with Revoke, shown only when there are some.
 *
 * @param props - Organization, caller, and the switch to the Agents tab.
 * @returns The card, or nothing without identities.
 */
export function AgentIdentitiesCard({
  organizationId,
  actor,
  onShowAll,
}: {
  organizationId: string;
  actor: AuthorizationActor;
  onShowAll: () => void;
}) {
  const { identities, readable, loading, error, refetch } = useAgentIdentities(
    organizationId,
    actor,
  );
  const { request, dialog } = useRevokeIdentity();
  if (!readable) return dialog;
  return (
    <section
      aria-labelledby="agent-identities-title"
      className="flex min-w-0 flex-col gap-2 rounded-card border border-line bg-panel p-4"
    >
      <h3
        id="agent-identities-title"
        className="m-0 flex flex-wrap items-center gap-2 text-ui font-semibold"
      >
        <Icon name="key" size={14} className="text-ink-2" />
        Agent identities
        <span className="font-normal text-ink-3">organization keys and repository grants</span>
      </h3>
      {/* An empty inventory is shown only once every readable list has loaded. */}
      {loading || error !== null ? (
        <OrganizationListState
          label="agent identities"
          error={loading ? null : error}
          retry={refetch}
        />
      ) : identities.length === 0 ? (
        <p className="m-0 text-ink-3">
          No organization key or repository grant yet. Organization agent accounts and Source
          control add them.
        </p>
      ) : (
        <ul className="m-0 list-none p-0">
          {identities.slice(0, CARD_ROWS).map((identity) => (
            <IdentityRow key={identity.key} identity={identity} onRevoke={request} />
          ))}
        </ul>
      )}
      {identities.length > CARD_ROWS && (
        <Button size="sm" className="self-start" onClick={onShowAll}>
          View all {identities.length}
        </Button>
      )}
      {dialog}
    </section>
  );
}

/**
 * The Agents tab: the organization's non-human identities with their scope
 * and Revoke, and the members who connected personal agent accounts.
 *
 * @param props - Organization, caller and the member list.
 * @returns The agents panel.
 */
export function AgentsPanel({
  organizationId,
  actor,
  members,
}: {
  organizationId: string;
  actor: AuthorizationActor;
  members: readonly OrganizationMemberView[];
}) {
  const { identities, loading, error, readable, refetch } = useAgentIdentities(
    organizationId,
    actor,
  );
  const { request, dialog } = useRevokeIdentity();
  const keys = identities.filter((identity) => identity.kind === 'provider-key');
  const grants = identities.filter((identity) => identity.kind === 'repository-grant');
  const connected = members.filter((member) => member.agentAccounts > 0);
  const canOpenMember = actionReason(actor, 'members.manage') === null;
  return (
    <>
      {!readable ? (
        <p className="m-0 text-ink-3">
          Organization keys and repository grants are visible to administrators.
        </p>
      ) : loading || (error !== null && identities.length === 0) ? (
        <OrganizationListState
          label="agent identities"
          error={loading ? null : error}
          retry={refetch}
        />
      ) : (
        <>
          <IdentitySection
            title="Organization provider keys"
            hint="API keys and tokens the organization shares with its members' sessions."
            empty="No organization provider keys."
          >
            {keys.map((identity) => (
              <IdentityRow key={identity.key} identity={identity} onRevoke={request} />
            ))}
          </IdentitySection>
          <IdentitySection
            title="Repository grants"
            hint="Repositories a source-control app installation may reach for this organization."
            empty="No repository grants."
          >
            {grants.map((identity) => (
              <IdentityRow key={identity.key} identity={identity} onRevoke={request} />
            ))}
          </IdentitySection>
        </>
      )}
      <IdentitySection
        title="Members' agent accounts"
        hint="Personal accounts members connected for their own sessions. Only their owner can remove them."
        empty="No member has connected an agent account."
      >
        {connected.map((member) => {
          const name = memberName(member);
          return (
            <li
              key={member.userId}
              className="flex min-h-11 items-center gap-3 border-b border-line py-1.5 last:border-b-0"
            >
              <MemberAvatar seed={member.userId} name={name} />
              {canOpenMember ? (
                <Link
                  to="/settings/organization/members/$userId"
                  params={{ userId: member.userId }}
                  className="min-w-0 flex-1 truncate text-ink no-underline hover:underline"
                >
                  {name}
                </Link>
              ) : (
                <span className="min-w-0 flex-1 truncate">{name}</span>
              )}
              <span className="text-ink-3">
                {member.agentAccounts} {member.agentAccounts === 1 ? 'account' : 'accounts'}
              </span>
            </li>
          );
        })}
      </IdentitySection>
      {dialog}
    </>
  );
}

function IdentitySection({
  title,
  hint,
  empty,
  children,
}: {
  title: string;
  hint: string;
  empty: string;
  children: ReactNode[];
}) {
  return (
    <section className="flex min-w-0 flex-col gap-1 rounded-card border border-line bg-panel p-4">
      <h3 className="m-0 text-ui font-semibold">{title}</h3>
      <p className="m-0 text-secondary text-ink-3">{hint}</p>
      {children.length === 0 ? (
        <p className="m-0 mt-2 text-ink-3">{empty}</p>
      ) : (
        <ul aria-label={title} className="m-0 mt-1 list-none p-0">
          {children}
        </ul>
      )}
    </section>
  );
}
