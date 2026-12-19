import {
  BUDGETS_SETTINGS_PAGE_PATH,
  MEMBER_DETAIL_LIMIT,
  ORGANIZATION_ROLES,
  mayRemoveMember,
  mayChangeRole,
  wouldLeaveNoOwner,
  type AuthorizationActor,
  type MemberDetail,
  type OrganizationRole,
} from '@app/protocol';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { useState, type ReactNode } from 'react';
import { formatDateTime } from '../../lib/format';
import { useNow } from '../../lib/use-now';
import { AgentBadge } from '../../ui/AgentBadge';
import { AGENT_LABELS, type AgentKind } from '../../ui/agents';
import { Button } from '../../ui/Button';
import { DropdownTrigger } from '../../ui/DropdownTrigger';
import { Icon } from '../../ui/Icon';
import { Menu } from '../../ui/Menu';
import { Pill } from '../../ui/Pill';
import { authKeys, meQuery } from '../auth/queries';
import { InstanceSettingsLayout } from '../instance-settings/InstanceSettingsLayout';
import {
  actionReason,
  organizationActor,
  organizationKeys,
  roleLabels,
} from '../organizations/access';
import { organizationErrorText, organizationsApi } from '../organizations/api';
import { OrganizationListState } from '../organizations/fields';
import { ConfirmDialog } from '../project-settings/ConfirmDialog';
import { FieldMessage } from '../project-settings/layout';
import { adminMemberKeys, adminMembersApi } from './api';
import { MemberAvatar } from './MemberAvatar';
import { memberName, sinceLabel } from './member-table-model';
import { MemberSelect } from './MemberSelect';
import { RemoveMemberDialog } from './RemoveMemberDialog';

/**
 * One member for administrators: profile, role and teams, projects and
 * sessions, connected agent accounts, recent activity and a usage link.
 *
 * @param props - The member's account id from the route.
 * @returns The member page.
 */
export function MemberDetailPage({ userId }: { userId: string }) {
  const { data: me } = useQuery(meQuery());
  const organization = me?.currentOrganization;
  const actor = organizationActor(me, organization?.role ?? null);
  const denied = actionReason(actor, 'audit_log.read');
  const detail = useQuery({
    queryKey: adminMemberKeys.detail(organization?.id ?? '', userId),
    queryFn: ({ signal }) => adminMembersApi.detail(organization?.id ?? '', userId, signal),
    enabled: organization != null && denied === null,
  });
  const title = detail.data === undefined ? 'Member' : memberName(detail.data.member);
  return (
    <InstanceSettingsLayout title={title} description={detail.data?.member.email}>
      <Link
        to="/settings/organization/members"
        className="inline-flex items-center gap-1 self-start text-secondary text-ink-2 no-underline hover:text-ink"
      >
        <Icon name="arrow-left" size={14} />
        Members
      </Link>
      {organization == null ? null : denied !== null ? (
        <FieldMessage tone="note">{denied}</FieldMessage>
      ) : detail.data === undefined ? (
        <OrganizationListState
          label="this member"
          error={detail.error}
          retry={() => {
            void detail.refetch();
          }}
        />
      ) : (
        <MemberDetailView organizationId={organization.id} actor={actor} detail={detail.data} />
      )}
    </InstanceSettingsLayout>
  );
}

function MemberDetailView({
  organizationId,
  actor,
  detail,
}: {
  organizationId: string;
  actor: AuthorizationActor;
  detail: MemberDetail;
}) {
  const { member } = detail;
  const client = useQueryClient();
  const now = useNow(60_000);
  const name = memberName(member);
  const members = useQuery({
    queryKey: organizationKeys.members(organizationId),
    queryFn: ({ signal }) => organizationsApi.members(organizationId, signal),
  });
  const teams = useQuery({
    queryKey: adminMemberKeys.teams(organizationId),
    queryFn: ({ signal }) => adminMembersApi.teams(organizationId, signal),
  });
  const [role, setRole] = useState<OrganizationRole | null>(null);
  const [removing, setRemoving] = useState(false);
  const navigate = useNavigate();
  const { data: me } = useQuery(meQuery());
  const self = me?.id === member.userId;
  const [notice, setNotice] = useState('');
  const refresh = () =>
    Promise.all([
      client.invalidateQueries({ queryKey: adminMemberKeys.detail(organizationId, member.userId) }),
      client.invalidateQueries({ queryKey: organizationKeys.members(organizationId) }),
      client.invalidateQueries({ queryKey: adminMemberKeys.teams(organizationId) }),
    ]);
  const changeRole = useMutation({
    mutationFn: (next: OrganizationRole) =>
      organizationsApi.changeRole(organizationId, member.userId, next),
    onSuccess: async () => {
      setRole(null);
      setNotice(`Role saved for ${member.email}.`);
      await Promise.all([refresh(), client.invalidateQueries({ queryKey: authKeys.me })]);
    },
  });
  const teamChange = useMutation({
    mutationFn: ({ teamId, add }: { teamId: string; add: boolean; name: string }) =>
      add
        ? adminMembersApi.addToTeam(organizationId, teamId, member.userId)
        : adminMembersApi.removeFromTeam(organizationId, teamId, member.userId),
    onSuccess: (_result, { add, name: team }) => {
      setNotice(add ? `Added to ${team}.` : `Removed from ${team}.`);
    },
    onSettled: refresh,
  });
  // A deactivated owner keeps the role but cannot keep the organization owned.
  const ownerCount = (members.data ?? []).filter(
    (person) => person.role === 'owner' && !person.disabled,
  ).length;
  const locked = members.data !== undefined && wouldLeaveNoOwner(ownerCount, member.role, null);
  const canRemove = !member.disabled && !locked && mayRemoveMember(actor, member.role);
  const roles = ORGANIZATION_ROLES.filter(
    (option) => option !== member.role && mayChangeRole(actor, member.role, option),
  );
  const memberTeamIds = new Set(member.teams.map((team) => team.id));
  const otherTeams = (teams.data?.teams ?? []).filter((team) => !memberTeamIds.has(team.id));
  // A removed (deactivated) member's page is read-only: inspection, no changes.
  const canEditTeams = teams.data?.canManage === true && !member.disabled;

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <section
        aria-label="Profile"
        className="flex flex-wrap items-center gap-3 rounded-card border border-line bg-panel p-4"
      >
        <MemberAvatar seed={member.userId} name={name} size={32} />
        <div className="flex min-w-0 flex-1 flex-col">
          <span className="flex flex-wrap items-center gap-2 font-medium">
            {name}
            {member.disabled && <Pill>Disabled</Pill>}
            {member.sso && <Pill>SSO</Pill>}
            {member.scim && <Pill>SCIM</Pill>}
          </span>
          <span className="truncate text-ink-3">{member.email}</span>
        </div>
        <dl className="m-0 grid grid-cols-[auto_auto] gap-x-4 gap-y-0.5 text-secondary">
          <dt className="text-ink-3">Joined</dt>
          <dd className="m-0">{new Date(member.joinedAt).toLocaleDateString()}</dd>
          <dt className="text-ink-3">Last active</dt>
          <dd className="m-0">
            {member.lastActiveAt === null ? 'Never' : sinceLabel(member.lastActiveAt, now)}
          </dd>
          <dt className="text-ink-3">Running agents</dt>
          <dd className="m-0 num">{member.runningSessions}</dd>
        </dl>
      </section>

      <div className="grid grid-cols-2 gap-4 mobile:grid-cols-1">
        <Panel title="Role">
          {roles.length > 0 && !member.disabled ? (
            <MemberSelect
              label={`Role for ${member.email}`}
              value={member.role}
              disabled={locked}
              className="self-start"
              options={[member.role, ...roles].map((option) => ({
                value: option,
                label: roleLabels[option],
              }))}
              onChange={(next) => {
                changeRole.reset();
                setRole(next);
              }}
            />
          ) : (
            <p className="m-0">{roleLabels[member.role]}</p>
          )}
          {locked && (
            <FieldMessage tone="note">
              Assign another owner first. The organization must have at least one owner.
            </FieldMessage>
          )}
        </Panel>
        <Panel title="Teams">
          {member.teams.length === 0 ? (
            <p className="m-0 text-ink-3">Not in a team.</p>
          ) : (
            <ul aria-label="Teams" className="m-0 flex list-none flex-wrap gap-1.5 p-0">
              {member.teams.map((team) => (
                <li
                  key={team.id}
                  className="inline-flex items-center gap-1 rounded-chip bg-badge py-0.5 pr-0.5 pl-2 text-secondary text-ink-2"
                >
                  {team.name}
                  {canEditTeams && (
                    <button
                      type="button"
                      aria-label={`Remove from ${team.name}`}
                      disabled={teamChange.isPending}
                      className="inline-flex size-6 items-center justify-center rounded-xs text-ink-3 hover:bg-hover hover:text-ink mobile:size-10"
                      onClick={() => {
                        teamChange.mutate({ teamId: team.id, add: false, name: team.name });
                      }}
                    >
                      <Icon name="x" size={12} />
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
          {canEditTeams && otherTeams.length > 0 && (
            <Menu
              label="Add to team"
              placement="bottom-start"
              items={otherTeams.map((team) => ({ value: team.id, label: team.name }))}
              onSelect={(teamId) => {
                const team = otherTeams.find((option) => option.id === teamId);
                if (team !== undefined)
                  teamChange.mutate({ teamId: team.id, add: true, name: team.name });
              }}
              renderTrigger={(props) => (
                <DropdownTrigger
                  {...props}
                  disabled={teamChange.isPending}
                  leading={<Icon name="plus" size={14} />}
                  className="self-start mobile:min-h-10"
                >
                  Add to team
                </DropdownTrigger>
              )}
            />
          )}
          {teamChange.isError && (
            <FieldMessage>{organizationErrorText(teamChange.error)}</FieldMessage>
          )}
        </Panel>
      </div>

      <div className="grid grid-cols-2 gap-4 mobile:grid-cols-1">
        <Panel title="Projects" count={detail.projects.length}>
          <List empty="No project in this organization.">
            {detail.projects.map((project) => (
              <li key={project.id} className={ROW}>
                <Link
                  to="/projects/$projectId"
                  params={{ projectId: project.id }}
                  className="min-w-0 flex-1 truncate text-ink no-underline hover:underline"
                >
                  {project.name}
                </Link>
                <span className="text-meta text-ink-3">
                  {project.relation === 'owner' ? 'Owner' : 'Member'}
                </span>
              </li>
            ))}
          </List>
        </Panel>
        <Panel title="Sessions" count={detail.sessions.length}>
          <List empty="No session yet.">
            {detail.sessions.map((session) => (
              <li key={session.id} className={ROW}>
                <Link
                  to="/sessions/$sessionId"
                  params={{ sessionId: session.id }}
                  className="min-w-0 flex-1 truncate text-ink no-underline hover:underline"
                >
                  {session.title}
                </Link>
                <span className="truncate text-meta text-ink-3">
                  {[session.projectName, session.endedAt === null ? session.status : 'ended']
                    .filter((part) => part !== null)
                    .join(' · ')}
                </span>
                <time className="text-meta text-ink-3" dateTime={session.lastActivityAt}>
                  {sinceLabel(session.lastActivityAt, now)}
                </time>
              </li>
            ))}
          </List>
        </Panel>
      </div>

      <div className="grid grid-cols-2 gap-4 mobile:grid-cols-1">
        <Panel
          title="Connected agent accounts"
          hint="Personal accounts for the member's own sessions. Only the member can remove them."
        >
          <List empty="No connected agent account.">
            {detail.agentAccounts.map((account) => {
              const agent = account.agent in AGENT_LABELS ? (account.agent as AgentKind) : null;
              return (
                <li key={account.id} className={ROW}>
                  {agent !== null && <AgentBadge agent={agent} decorative />}
                  <span className="min-w-0 flex-1 truncate">
                    {agent === null ? account.agent : AGENT_LABELS[agent]} · {account.label}
                  </span>
                  <span className="text-meta text-ink-3">
                    {account.lastSignInAt === null
                      ? `Added ${new Date(account.createdAt).toLocaleDateString()}`
                      : `Signed in ${sinceLabel(account.lastSignInAt, now)} ago`}
                  </span>
                </li>
              );
            })}
          </List>
        </Panel>
        <Panel title="Recent activity">
          <List empty="No recorded activity in this organization.">
            {detail.activity.map((event) => (
              <li key={event.id} className={ROW}>
                <span className="min-w-0 flex-1 truncate">{actionLabel(event.action)}</span>
                {event.outcome !== 'success' && <Pill>{event.outcome}</Pill>}
                <time
                  className="text-meta text-ink-3"
                  dateTime={event.occurredAt}
                  title={formatDateTime(event.occurredAt)}
                >
                  {sinceLabel(event.occurredAt, now)}
                </time>
              </li>
            ))}
          </List>
        </Panel>
      </div>

      <div className="grid grid-cols-2 gap-4 mobile:grid-cols-1">
        <Panel title="Usage">
          <p className="m-0 text-ink-2">
            Consumption of this member's sessions by model and by project, against the
            organization's budgets.
          </p>
          <Link
            to={BUDGETS_SETTINGS_PAGE_PATH}
            search={{ member: member.userId }}
            className="inline-flex items-center gap-1 self-start text-secondary"
          >
            Open {name}'s usage
            <Icon name="arrow-right" size={12} />
          </Link>
        </Panel>
        <Panel title="Remove from organization">
          {member.disabled ? (
            <p className="m-0 text-ink-2">
              {member.scim
                ? 'This account is deactivated. Your identity provider (SCIM) can reactivate it.'
                : 'This account is deactivated. It cannot be reactivated yet.'}
            </p>
          ) : (
            <>
              <p className="m-0 text-ink-2">
                Deactivates the account: they can no longer sign in. Their running sessions stop and
                the projects they own move to you. Sessions, projects and personal agent accounts
                are kept.
              </p>
              {canRemove ? (
                <Button
                  variant="destructive"
                  touchTarget
                  className="self-start"
                  onClick={() => {
                    setRemoving(true);
                  }}
                >
                  {self ? 'Leave organization' : 'Remove from organization'}
                </Button>
              ) : (
                <p className="m-0 text-meta text-ink-3">
                  {locked
                    ? 'Assign another owner first. The organization must have at least one owner.'
                    : 'Only an owner or an instance administrator can remove an owner.'}
                </p>
              )}
            </>
          )}
        </Panel>
      </div>

      <RemoveMemberDialog
        organizationId={organizationId}
        member={removing ? member : null}
        self={self}
        // The list is capped: when it may be partial, the dialog says projects move without listing them.
        ownedProjects={
          detail.projects.length >= MEMBER_DETAIL_LIMIT
            ? undefined
            : detail.projects
                .filter((project) => project.relation === 'owner')
                .map((project) => project.name)
        }
        onClose={() => {
          setRemoving(false);
        }}
        onRemoved={() => {
          setRemoving(false);
          if (!self) void navigate({ to: '/settings/organization/members' });
        }}
      />
      <p role="status" className="sr-only">
        {notice}
      </p>
      <ConfirmDialog
        open={role !== null}
        title={`Change role for ${member.email}?`}
        description={role === null ? '' : `The new role will be ${roleLabels[role]}.`}
        confirmLabel="Change role"
        pendingLabel="Saving…"
        pending={changeRole.isPending}
        error={changeRole.isError ? new Error(organizationErrorText(changeRole.error)) : null}
        onConfirm={() => {
          if (role !== null) changeRole.mutate(role);
        }}
        onClose={() => {
          setRole(null);
        }}
      />
    </div>
  );
}

const ROW = 'flex min-h-9 items-center gap-2 border-b border-line py-1 last:border-b-0';

/**
 * An audit action in words: `team.member_added` gives "Team member added".
 *
 * @param action - The audit action.
 * @returns The label.
 */
function actionLabel(action: string): string {
  const text = action.replace(/[._]/g, ' ').trim();
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function Panel({
  title,
  count,
  hint,
  children,
}: {
  title: string;
  count?: number;
  hint?: string;
  children: ReactNode;
}) {
  return (
    <section className="flex min-w-0 flex-col gap-2 rounded-card border border-line bg-panel p-4">
      <h3 className="m-0 flex items-center gap-2 text-ui font-semibold">
        {title}
        {count !== undefined && <span className="num font-normal text-ink-3">{count}</span>}
      </h3>
      {hint !== undefined && <p className="m-0 text-secondary text-ink-3">{hint}</p>}
      {children}
    </section>
  );
}

function List({ empty, children }: { empty: string; children: ReactNode[] }) {
  return children.length === 0 ? (
    <p className="m-0 text-ink-3">{empty}</p>
  ) : (
    <ul className="m-0 list-none p-0">{children}</ul>
  );
}
