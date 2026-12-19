import {
  ORGANIZATION_ROLES,
  mayChangeRole,
  mayRemoveMember,
  mayRevokeInvitation,
  wouldLeaveNoOwner,
  type AuthorizationActor,
  type Invitation,
  type OrganizationMemberView,
  type OrganizationRole,
  type TeamIdentity,
} from '@app/protocol';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useId, useMemo, useState, type ReactNode } from 'react';
import { useNow } from '../../lib/use-now';
import { Button } from '../../ui/Button';
import { Chip } from '../../ui/Chip';
import { cx } from '../../ui/cx';
import { Icon } from '../../ui/Icon';
import { IconButton } from '../../ui/IconButton';
import { Menu } from '../../ui/Menu';
import { Pill } from '../../ui/Pill';
import { SearchField } from '../../ui/SearchField';
import { SegmentedControl } from '../../ui/SegmentedControl';
import { authKeys, meQuery } from '../auth/queries';
import { actionReason, organizationKeys, roleLabels } from '../organizations/access';
import { organizationErrorText, organizationsApi } from '../organizations/api';
import { OrganizationListState } from '../organizations/fields';
import { ConfirmDialog } from '../project-settings/ConfirmDialog';
import { FieldMessage } from '../project-settings/layout';
import { AgentsPanel, AgentIdentitiesCard } from './AgentsPanel';
import { adminMemberKeys, adminMembersApi } from './api';
import { InheritanceCard } from './InheritanceCard';
import { InviteDialog, type InviteDraft } from './InviteDialog';
import { MemberAvatar } from './MemberAvatar';
import { MemberSelect } from './MemberSelect';
import { RemoveMemberDialog } from './RemoveMemberDialog';
import {
  MEMBER_PAGE_SIZE,
  memberName,
  memberRows,
  nextSort,
  rowKey,
  sinceLabel,
  type MemberFilters,
  type MemberRow,
  type MemberSort,
  type MemberSortKey,
} from './member-table-model';

type MemberChange = { member: OrganizationMemberView; role: OrganizationRole };
type Tab = 'people' | 'agents';

const LAST_OWNER = 'Assign another owner first. The organization must have at least one owner.';

/** Props of {@link AdminMembers}. */
export interface AdminMembersProps {
  /** The organization; only its id is read. */
  organization: { id: string };
  actor: AuthorizationActor;
}

/**
 * The organization's members page: people and pending invitations in one
 * table (search, filters, sort, pages), the organization's agent identities,
 * and the policy inheritance.
 *
 * @param props - The organization and the caller's role.
 * @returns The members page.
 */
export function AdminMembers({ organization, actor }: AdminMembersProps) {
  const id = organization.id;
  const client = useQueryClient();
  const { data: me } = useQuery(meQuery());
  const canManage = actionReason(actor, 'members.manage') === null;
  const canReadInvites = actionReason(actor, 'invitations.read') === null;
  const canInvite = actionReason(actor, 'invitations.manage') === null;
  const membersKey = organizationKeys.members(id);
  const members = useQuery({
    queryKey: membersKey,
    queryFn: ({ signal }) => organizationsApi.members(id, signal),
    refetchInterval: 30_000,
  });
  const invitationsKey = organizationKeys.invitations(id);
  const invitations = useQuery({
    queryKey: invitationsKey,
    queryFn: ({ signal }) => organizationsApi.invitations(id, signal),
    enabled: canReadInvites,
    refetchInterval: 30_000,
  });
  const teams = useQuery({
    queryKey: adminMemberKeys.teams(id),
    queryFn: ({ signal }) => adminMembersApi.teams(id, signal),
  });
  const directory = useQuery({
    queryKey: adminMemberKeys.directory(id),
    queryFn: ({ signal }) => adminMembersApi.directory(id, signal),
  });
  const [tab, setTab] = useState<Tab>('people');
  const [invite, setInvite] = useState<InviteDraft | null>(null);
  const [change, setChange] = useState<MemberChange | null>(null);
  const [revoking, setRevoking] = useState<Invitation | null>(null);
  const [removing, setRemoving] = useState<OrganizationMemberView | null>(null);
  const [notice, setNotice] = useState('');
  const now = useNow(60_000);

  const update = useMutation({
    mutationFn: ({ member, role }: MemberChange) =>
      organizationsApi.changeRole(id, member.userId, role),
    onSuccess: async (_result, { member }) => {
      setChange(null);
      setNotice(`Role saved for ${member.email}.`);
      await Promise.all([
        client.invalidateQueries({ queryKey: membersKey }),
        client.invalidateQueries({ queryKey: authKeys.me }),
      ]);
    },
    onError: () => {
      void client.invalidateQueries({ queryKey: membersKey });
    },
  });
  const revoke = useMutation({
    mutationFn: (invitation: Invitation) => organizationsApi.revoke(id, invitation.id),
    onSuccess: () => {
      setRevoking(null);
      setNotice('Invitation revoked.');
    },
    onSettled: () => client.invalidateQueries({ queryKey: invitationsKey }),
  });

  const allTeams = useMemo(
    () => teamsOf(teams.data?.teams, members.data),
    [teams.data, members.data],
  );
  const directoryPill = directoryLabel(directory.data, now);

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <header className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <SegmentedControl<Tab>
          label="Members view"
          value={tab}
          onChange={setTab}
          options={[
            { value: 'people', label: 'People', panelId: 'members-people' },
            { value: 'agents', label: 'Agents', panelId: 'members-agents' },
          ]}
        />
        {directoryPill !== null && (
          <span className="inline-flex items-center gap-1 rounded-pill border border-green/30 bg-green/10 px-2 py-0.5 text-meta whitespace-nowrap text-green">
            <Icon name="check" size={12} />
            {directoryPill}
          </span>
        )}
        <span className="ml-auto text-secondary text-ink-3 mobile:ml-0">
          {members.data === undefined
            ? ''
            : `${plural(members.data.filter((member) => !member.disabled).length, 'person', 'people')} · ${plural(allTeams.length, 'team', 'teams')}`}
        </span>
        {canInvite && (
          <Button
            variant="secondary"
            icon="plus"
            touchTarget
            onClick={() => {
              setInvite({});
            }}
          >
            Invite
          </Button>
        )}
      </header>
      {tab === 'people' ? (
        <div id="members-people" role="tabpanel" className="flex min-w-0 flex-col gap-4">
          {members.data === undefined ? (
            <OrganizationListState
              label="members"
              error={members.error}
              retry={() => {
                void members.refetch();
              }}
            />
          ) : (
            <PeopleTable
              members={members.data}
              invitations={canReadInvites ? (invitations.data ?? []) : []}
              teams={allTeams}
              actor={actor}
              meId={me?.id}
              canManage={canManage}
              canInvite={canInvite}
              now={now}
              onChangeRole={(next) => {
                update.reset();
                setNotice('');
                setChange(next);
              }}
              onResend={(invitation) => {
                setInvite({ email: invitation.email, role: invitation.role });
              }}
              onRevoke={(invitation) => {
                revoke.reset();
                setNotice('');
                setRevoking(invitation);
              }}
              onRemove={(member) => {
                setNotice('');
                setRemoving(member);
              }}
            />
          )}
          {!canManage && (
            <FieldMessage tone="note">{actionReason(actor, 'members.manage')}</FieldMessage>
          )}
          <BottomCards
            organizationId={id}
            actor={actor}
            onShowAgents={() => {
              setTab('agents');
            }}
          />
        </div>
      ) : (
        <div id="members-agents" role="tabpanel" className="flex min-w-0 flex-col gap-4">
          <AgentsPanel organizationId={id} actor={actor} members={members.data ?? []} />
        </div>
      )}
      <p role="status" className="sr-only">
        {notice}
      </p>
      <RemoveMemberDialog
        organizationId={id}
        member={removing}
        self={removing !== null && removing.userId === me?.id}
        onClose={() => {
          setRemoving(null);
        }}
        onRemoved={(member, result) => {
          setRemoving(null);
          setNotice(
            `${member.email} was removed from the organization.${
              result.transferredProjects.length === 0
                ? ''
                : ` ${result.transferredProjects.length} ${result.transferredProjects.length === 1 ? 'project' : 'projects'} moved.`
            }`,
          );
        }}
      />
      <InviteDialog
        draft={invite}
        organizationId={id}
        actor={actor}
        invitations={invitations.data ?? []}
        onClose={() => {
          setInvite(null);
        }}
      />
      <ConfirmDialog
        open={change !== null}
        title={`Change role for ${change?.member.email ?? ''}?`}
        description={change === null ? '' : `The new role will be ${roleLabels[change.role]}.`}
        confirmLabel="Change role"
        pendingLabel="Saving…"
        pending={update.isPending}
        error={update.isError ? new Error(organizationErrorText(update.error)) : null}
        onConfirm={() => {
          if (change !== null) update.mutate(change);
        }}
        onClose={() => {
          setChange(null);
        }}
      />
      <ConfirmDialog
        open={revoking !== null}
        title={`Revoke invitation for ${revoking?.email ?? 'this email'}?`}
        description="The invitee will need a new link to join the organization."
        confirmLabel="Revoke invitation"
        destructive
        pendingLabel="Revoking…"
        pending={revoke.isPending}
        error={revoke.isError ? new Error(organizationErrorText(revoke.error)) : null}
        onConfirm={() => {
          if (revoking !== null) revoke.mutate(revoking);
        }}
        onClose={() => {
          setRevoking(null);
        }}
      />
    </div>
  );
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/**
 * Every team, from the directory when readable, else from the member rows.
 *
 * @param directory - The team directory, once loaded.
 * @param members - The members, once loaded.
 * @returns The teams by name.
 */
function teamsOf(
  directory: readonly TeamIdentity[] | undefined,
  members: readonly OrganizationMemberView[] | undefined,
): TeamIdentity[] {
  const byId = new Map<string, TeamIdentity>();
  for (const team of directory ?? []) byId.set(team.id, { id: team.id, name: team.name });
  for (const member of members ?? []) for (const team of member.teams) byId.set(team.id, team);
  return [...byId.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function directoryLabel(
  status: { sso: boolean; scim: boolean; lastSyncAt: string | null } | undefined,
  now: number,
): string | null {
  if (status === undefined || (!status.sso && !status.scim)) return null;
  const scim = !status.scim
    ? null
    : status.lastSyncAt === null
      ? 'SCIM not synced yet'
      : sinceLabel(status.lastSyncAt, now) === 'now'
        ? 'SCIM synced just now'
        : `SCIM synced ${sinceLabel(status.lastSyncAt, now)} ago`;
  return [status.sso ? 'SSO' : null, scim].filter((part) => part !== null).join(' · ');
}

const COLUMNS: readonly { key: MemberSortKey; label: string; className: string }[] = [
  { key: 'name', label: 'Name', className: 'w-[38%]' },
  { key: 'role', label: 'Role', className: 'w-[16%]' },
  { key: 'teams', label: 'Teams', className: 'w-[20%]' },
  { key: 'agents', label: 'Running agents', className: 'w-[12%]' },
  { key: 'lastActive', label: 'Last active', className: 'w-[10%]' },
];

function PeopleTable({
  members,
  invitations,
  teams,
  actor,
  meId,
  canManage,
  canInvite,
  now,
  onChangeRole,
  onResend,
  onRevoke,
  onRemove,
}: {
  members: readonly OrganizationMemberView[];
  invitations: readonly Invitation[];
  teams: readonly TeamIdentity[];
  actor: AuthorizationActor;
  meId: string | undefined;
  canManage: boolean;
  canInvite: boolean;
  now: number;
  onChangeRole: (change: MemberChange) => void;
  onResend: (invitation: Invitation) => void;
  onRevoke: (invitation: Invitation) => void;
  onRemove: (member: OrganizationMemberView) => void;
}) {
  const [filters, setFilters] = useState<MemberFilters>({
    query: '',
    role: 'all',
    team: 'all',
    view: 'active',
  });
  const removedCount = members.filter((member) => member.disabled).length;
  const [sort, setSort] = useState<MemberSort | null>(null);
  const [page, setPage] = useState(0);
  const rows = useMemo(
    () => memberRows(members, invitations, filters, sort),
    [members, invitations, filters, sort],
  );
  const pages = Math.max(1, Math.ceil(rows.length / MEMBER_PAGE_SIZE));
  const current = Math.min(page, pages - 1);
  const visible = rows.slice(current * MEMBER_PAGE_SIZE, (current + 1) * MEMBER_PAGE_SIZE);
  // A deactivated owner keeps the role but cannot keep the organization owned.
  const ownerCount = members.filter((member) => member.role === 'owner' && !member.disabled).length;
  const filter = (next: Partial<MemberFilters>) => {
    setFilters((previous) => ({ ...previous, ...next }));
    setPage(0);
  };
  const filtered = filters.query.trim() !== '' || filters.role !== 'all' || filters.team !== 'all';

  return (
    <>
      <div className="flex flex-wrap items-end gap-2">
        <SearchField
          label="Search members"
          placeholder="Search by name, email or team"
          value={filters.query}
          className="min-w-[220px] flex-1 mobile:basis-full"
          onChange={(event) => {
            filter({ query: event.target.value });
          }}
        />
        <MemberSelect
          label="Filter by role"
          value={filters.role}
          className="w-40 mobile:flex-1"
          options={[
            { value: 'all', label: 'All roles' },
            ...ORGANIZATION_ROLES.map((role) => ({ value: role, label: roleLabels[role] })),
          ]}
          onChange={(role) => {
            filter({ role });
          }}
        />
        <MemberSelect
          label="Filter by team"
          value={filters.team}
          className="w-44 mobile:flex-1"
          options={[
            { value: 'all', label: 'All teams' },
            { value: 'none', label: 'No team' },
            ...teams.map((team) => ({ value: team.id, label: team.name })),
          ]}
          onChange={(team) => {
            filter({ team });
          }}
        />
        {(removedCount > 0 || filters.view === 'removed') && (
          <MemberSelect
            label="Show"
            value={filters.view}
            className="w-44 mobile:flex-1"
            options={[
              { value: 'active', label: 'Active members' },
              { value: 'removed', label: `Removed (${removedCount})` },
            ]}
            onChange={(view) => {
              filter({ view });
            }}
          />
        )}
        <div className="hidden w-full mobile:block">
          <MemberSelect
            label="Sort members"
            value={sort === null ? 'default' : `${sort.key}:${sort.direction}`}
            className="w-full"
            options={[
              { value: 'default', label: 'Sort: role, then email' },
              { value: 'name:asc', label: 'Sort: name' },
              { value: 'lastActive:desc', label: 'Sort: recently active' },
              { value: 'agents:desc', label: 'Sort: running agents' },
            ]}
            onChange={(next) => {
              const [key, direction] = next.split(':');
              const column = COLUMNS.find((option) => option.key === key);
              setSort(
                column === undefined
                  ? null
                  : { key: column.key, direction: direction === 'desc' ? 'desc' : 'asc' },
              );
            }}
          />
        </div>
      </div>
      {rows.length === 0 ? (
        <div className="flex flex-col items-start gap-2 rounded-card border border-dashed border-line p-6 text-ink-2">
          <p className="m-0">
            {filtered
              ? 'No members match these filters.'
              : filters.view === 'removed'
                ? 'No removed member.'
                : 'No members yet.'}
          </p>
          {filtered ? (
            <Button
              size="sm"
              onClick={() => {
                filter({ query: '', role: 'all', team: 'all' });
              }}
            >
              Clear filters
            </Button>
          ) : (
            canInvite && <p className="m-0 text-ink-3">Invite people to get started.</p>
          )}
        </div>
      ) : (
        <table
          aria-label="Members"
          className="w-full table-fixed border-collapse text-ui mobile:block mobile:table-auto"
        >
          <thead className="mobile:hidden">
            <tr className="border-b border-line">
              {COLUMNS.map((column) => (
                <th
                  key={column.key}
                  scope="col"
                  aria-sort={
                    sort?.key !== column.key
                      ? undefined
                      : sort.direction === 'asc'
                        ? 'ascending'
                        : 'descending'
                  }
                  className={cx(
                    'px-2 py-2 text-left text-meta font-normal text-ink-3',
                    column.className,
                  )}
                >
                  <button
                    type="button"
                    className="inline-flex items-center gap-1 rounded-xs text-ink-3 hover:text-ink-2"
                    onClick={() => {
                      setSort((previous) => nextSort(previous, column.key));
                      setPage(0);
                    }}
                  >
                    {column.label}
                    {sort?.key === column.key && (
                      <Icon name={sort.direction === 'asc' ? 'arrow-up' : 'arrow-down'} size={12} />
                    )}
                  </button>
                </th>
              ))}
              <th scope="col" className="w-12 px-2 py-2">
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody className="mobile:block">
            {visible.map((row) => (
              <TableRow
                key={rowKey(row)}
                row={row}
                actor={actor}
                meId={meId}
                ownerCount={ownerCount}
                canManage={canManage}
                canInvite={canInvite}
                now={now}
                onChangeRole={onChangeRole}
                onResend={onResend}
                onRevoke={onRevoke}
                onRemove={onRemove}
              />
            ))}
          </tbody>
        </table>
      )}
      {rows.length > MEMBER_PAGE_SIZE && (
        <nav
          aria-label="Member pages"
          className="flex items-center justify-end gap-2 text-secondary"
        >
          <span className="text-ink-3">
            {current * MEMBER_PAGE_SIZE + 1}–
            {Math.min(rows.length, (current + 1) * MEMBER_PAGE_SIZE)} of {rows.length}
          </span>
          <Button
            size="sm"
            touchTarget
            disabled={current === 0}
            onClick={() => {
              setPage(current - 1);
            }}
          >
            Previous
          </Button>
          <Button
            size="sm"
            touchTarget
            disabled={current >= pages - 1}
            onClick={() => {
              setPage(current + 1);
            }}
          >
            Next
          </Button>
        </nav>
      )}
    </>
  );
}

const CELL = 'px-2 py-2 align-middle mobile:block mobile:p-0';

function TableRow({
  row,
  actor,
  meId,
  ownerCount,
  canManage,
  canInvite,
  now,
  onChangeRole,
  onResend,
  onRevoke,
  onRemove,
}: {
  row: MemberRow;
  actor: AuthorizationActor;
  meId: string | undefined;
  ownerCount: number;
  canManage: boolean;
  canInvite: boolean;
  now: number;
  onChangeRole: (change: MemberChange) => void;
  onResend: (invitation: Invitation) => void;
  onRevoke: (invitation: Invitation) => void;
  onRemove: (member: OrganizationMemberView) => void;
}) {
  const reasonId = useId();
  const rowClass =
    'border-b border-line hover:bg-hover mobile:flex mobile:flex-wrap mobile:items-center mobile:gap-x-3 mobile:gap-y-2 mobile:py-3';
  if (row.kind === 'invitation') {
    const { invitation } = row;
    const mayRevoke = canInvite && mayRevokeInvitation(actor, invitation.role);
    return (
      <tr className={rowClass}>
        <td className={cx(CELL, 'mobile:basis-full')}>
          <NameCell seed={invitation.email} name={invitation.email} email={null}>
            <Pill>Pending</Pill>
          </NameCell>
        </td>
        <td className={cx(CELL, 'text-ink-2')}>{roleLabels[invitation.role]}</td>
        <td className={cx(CELL, 'mobile:flex-1')} colSpan={4}>
          <div className="flex flex-wrap items-center justify-end gap-2 mobile:justify-start">
            <span className="mr-auto text-meta text-ink-3">
              Expires{' '}
              <time dateTime={invitation.expiresAt}>
                {new Date(invitation.expiresAt).toLocaleDateString()}
              </time>
            </span>
            {mayRevoke && (
              <>
                <Button
                  size="sm"
                  touchTarget
                  aria-label={`Resend invitation to ${invitation.email}`}
                  onClick={() => {
                    onResend(invitation);
                  }}
                >
                  Resend
                </Button>
                <Button
                  size="sm"
                  touchTarget
                  aria-label={`Revoke invitation for ${invitation.email}`}
                  onClick={() => {
                    onRevoke(invitation);
                  }}
                >
                  Revoke
                </Button>
              </>
            )}
          </div>
        </td>
      </tr>
    );
  }
  const { member } = row;
  const name = memberName(member);
  const locked = !member.disabled && wouldLeaveNoOwner(ownerCount, member.role, null);
  const roles = ORGANIZATION_ROLES.filter(
    (role) => role !== member.role && mayChangeRole(actor, member.role, role),
  );
  return (
    <tr className={rowClass}>
      <td className={cx(CELL, 'mobile:basis-full')}>
        <NameCell
          seed={member.userId}
          name={name}
          email={member.email}
          link={canManage ? member.userId : null}
        >
          {member.userId === meId && <span className="text-meta text-ink-3">(you)</span>}
          {member.disabled && <Pill>Removed</Pill>}
        </NameCell>
      </td>
      <td className={CELL}>
        {/* A removed account keeps its stored role, read-only. */}
        {roles.length > 0 && !member.disabled ? (
          <MemberSelect
            label={`Role for ${member.email}`}
            value={member.role}
            disabled={locked}
            describedBy={locked ? reasonId : undefined}
            className="w-36 mobile:w-40"
            options={[member.role, ...roles].map((role) => ({
              value: role,
              label: roleLabels[role],
            }))}
            onChange={(role) => {
              onChangeRole({ member, role });
            }}
          />
        ) : (
          <span className="text-ink-2">{roleLabels[member.role]}</span>
        )}
        {locked && (
          <span id={reasonId} className="mt-1 block text-meta text-ink-3" title={LAST_OWNER}>
            Last owner
            <span className="sr-only">. {LAST_OWNER}</span>
          </span>
        )}
      </td>
      <td className={cx(CELL, 'mobile:flex-1')}>
        <TeamChips teams={member.teams} />
      </td>
      <td className={cx(CELL, 'num text-ink-2')}>
        <span className="hidden text-meta text-ink-3 mobile:inline">Running agents </span>
        {member.runningSessions}
      </td>
      <td className={cx(CELL, 'text-ink-2')}>
        <span className="hidden text-meta text-ink-3 mobile:inline">Active </span>
        {member.lastActiveAt === null ? (
          'Never'
        ) : (
          <time
            dateTime={member.lastActiveAt}
            title={new Date(member.lastActiveAt).toLocaleString()}
          >
            {sinceLabel(member.lastActiveAt, now)}
          </time>
        )}
      </td>
      <td className={cx(CELL, 'text-right mobile:ml-auto')}>
        {canManage && !member.disabled && !locked && mayRemoveMember(actor, member.role) && (
          <Menu
            label={`Actions for ${member.email}`}
            placement="bottom-end"
            items={[
              {
                value: 'remove',
                label: member.userId === meId ? 'Leave organization…' : 'Remove from organization…',
                leading: <Icon name="trash" size={16} />,
              },
            ]}
            onSelect={() => {
              onRemove(member);
            }}
            renderTrigger={(props) => (
              <IconButton
                {...props}
                icon="more-vertical"
                label={`Actions for ${member.email}`}
                muted
              />
            )}
          />
        )}
      </td>
    </tr>
  );
}

function NameCell({
  seed,
  name,
  email,
  link = null,
  children,
}: {
  seed: string;
  name: string;
  email: string | null;
  link?: string | null;
  children?: ReactNode;
}) {
  return (
    <div className="flex min-w-0 items-center gap-2.5">
      <MemberAvatar seed={seed} name={name} />
      {link === null ? (
        <span className="truncate font-medium text-ink">{name}</span>
      ) : (
        <Link
          to="/settings/organization/members/$userId"
          params={{ userId: link }}
          className="truncate font-medium text-ink no-underline hover:underline"
        >
          {name}
        </Link>
      )}
      {email !== null && <span className="min-w-0 truncate text-ink-3">{email}</span>}
      {children}
    </div>
  );
}

/**
 * A member's teams as grey chips, three at most and a count of the others.
 *
 * @param props - The teams.
 * @returns The chips, or a dash without a team.
 */
export function TeamChips({ teams }: { teams: readonly TeamIdentity[] }) {
  if (teams.length === 0) return <span className="text-ink-3">—</span>;
  const shown = teams.slice(0, 3);
  return (
    <span className="flex flex-wrap gap-1">
      {shown.map((team) => (
        <Chip variant="neutral" key={team.id}>
          {team.name}
        </Chip>
      ))}
      {teams.length > shown.length && <Chip variant="neutral">+{teams.length - shown.length}</Chip>}
    </span>
  );
}

function BottomCards({
  organizationId,
  actor,
  onShowAgents,
}: {
  organizationId: string;
  actor: AuthorizationActor;
  onShowAgents: () => void;
}) {
  const policies = useQuery({
    queryKey: adminMemberKeys.policies(organizationId),
    queryFn: ({ signal }) => adminMembersApi.policies(organizationId, signal),
  });
  // Identities show for whoever may read keys or grants (their card has an empty state).
  const showIdentities =
    actionReason(actor, 'agent_accounts.read_managed') === null ||
    actionReason(actor, 'repository_grants.read') === null;
  const identities = (
    <AgentIdentitiesCard organizationId={organizationId} actor={actor} onShowAll={onShowAgents} />
  );
  return (
    <div
      className={cx(
        'grid items-start gap-4 mobile:grid-cols-1',
        showIdentities ? 'grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)]' : 'max-w-[520px] grid-cols-1',
      )}
    >
      {showIdentities && <div className="min-w-0">{identities}</div>}
      <div className="min-w-0">
        {policies.data !== undefined && (
          <InheritanceCard
            settings={policies.data}
            instanceLink={actionReason(actor, 'instance.policies.read') === null}
          />
        )}
      </div>
    </div>
  );
}
