import type { Invitation, OrganizationMemberView, OrganizationRole } from '@app/protocol';

/** Columns the member table sorts by. */
export type MemberSortKey = 'name' | 'role' | 'teams' | 'agents' | 'lastActive';

/** Sort column and direction of the member table. */
export interface MemberSort {
  key: MemberSortKey;
  direction: 'asc' | 'desc';
}

/** Search text and filters of the member table. */
export interface MemberFilters {
  query: string;
  /** A role, or `all`. */
  role: OrganizationRole | 'all';
  /** A team id, `none` for members without a team, or `all`. */
  team: string;
  /**
   * `active` (the default list, with pending invitations) or `removed`:
   * deactivated accounts, read-only and out of the people count.
   */
  view: 'active' | 'removed';
}

/** One row of the member table: a member or a pending invitation. */
export type MemberRow =
  | { kind: 'member'; member: OrganizationMemberView }
  | { kind: 'invitation'; invitation: Invitation };

/** Rows per page of the member table; 500 members make ten pages. */
export const MEMBER_PAGE_SIZE = 50;

const ROLE_RANK: Record<OrganizationRole, number> = { owner: 0, admin: 1, member: 2, viewer: 3 };

/**
 * The name a member is shown by.
 *
 * @param member - The member.
 * @returns The display name, or the email's local part.
 */
export function memberName(member: Pick<OrganizationMemberView, 'displayName' | 'email'>): string {
  const name = member.displayName?.trim();
  return name !== undefined && name !== '' ? name : (member.email.split('@')[0] ?? member.email);
}

function rowRole(row: MemberRow): OrganizationRole {
  return row.kind === 'member' ? row.member.role : row.invitation.role;
}

function matches(row: MemberRow, filters: MemberFilters): boolean {
  const removed = row.kind === 'member' && row.member.disabled;
  if (removed !== (filters.view === 'removed')) return false;
  if (filters.role !== 'all' && rowRole(row) !== filters.role) return false;
  const teams = row.kind === 'member' ? row.member.teams : [];
  if (filters.team === 'none' && teams.length > 0) return false;
  if (filters.team !== 'all' && filters.team !== 'none') {
    if (!teams.some((team) => team.id === filters.team)) return false;
  }
  const query = filters.query.trim().toLowerCase();
  if (query === '') return true;
  const haystack =
    row.kind === 'member'
      ? [memberName(row.member), row.member.email, ...teams.map((team) => team.name)]
      : [row.invitation.email];
  return haystack.some((text) => text.toLowerCase().includes(query));
}

function compare(a: MemberRow, b: MemberRow, key: MemberSortKey): number {
  const member = (row: MemberRow) => (row.kind === 'member' ? row.member : null);
  switch (key) {
    case 'role':
      return ROLE_RANK[rowRole(a)] - ROLE_RANK[rowRole(b)];
    case 'teams':
      return (member(a)?.teams.length ?? 0) - (member(b)?.teams.length ?? 0);
    case 'agents':
      return (member(a)?.runningSessions ?? 0) - (member(b)?.runningSessions ?? 0);
    case 'lastActive': {
      const time = (row: MemberRow) => Date.parse(member(row)?.lastActiveAt ?? '') || 0;
      return time(a) - time(b);
    }
    case 'name': {
      const name = (row: MemberRow) =>
        row.kind === 'member' ? memberName(row.member) : row.invitation.email;
      return name(a).localeCompare(name(b), undefined, { sensitivity: 'base' });
    }
  }
}

/**
 * Builds the visible rows: pending invitations after the members, filtered,
 * then sorted (ties keep the server's order: owners first, then by email).
 *
 * @param members - The organization's members.
 * @param invitations - Invitations the caller may read; only pending ones show.
 * @param filters - Search text and filters.
 * @param sort - Column and direction, or null for the server's order.
 * @returns The rows to page through.
 */
export function memberRows(
  members: readonly OrganizationMemberView[],
  invitations: readonly Invitation[],
  filters: MemberFilters,
  sort: MemberSort | null,
): MemberRow[] {
  const rows: MemberRow[] = [
    ...members.map((member) => ({ kind: 'member' as const, member })),
    ...invitations
      .filter((invitation) => invitation.status === 'pending')
      .map((invitation) => ({ kind: 'invitation' as const, invitation })),
  ].filter((row) => matches(row, filters));
  if (sort === null) return rows;
  const sign = sort.direction === 'asc' ? 1 : -1;
  return rows
    .map((row, index) => ({ row, index }))
    .sort((a, b) => sign * compare(a.row, b.row, sort.key) || a.index - b.index)
    .map(({ row }) => row);
}

/**
 * The key of a row, stable across pages.
 *
 * @param row - A row.
 * @returns A unique key.
 */
export function rowKey(row: MemberRow): string {
  return row.kind === 'member' ? `member:${row.member.userId}` : `invite:${row.invitation.id}`;
}

/**
 * The next sort after a click on a column header: ascending, descending,
 * then back to the server's order.
 *
 * @param current - The current sort.
 * @param key - The clicked column.
 * @returns The next sort.
 */
export function nextSort(current: MemberSort | null, key: MemberSortKey): MemberSort | null {
  if (current?.key !== key) return { key, direction: key === 'lastActive' ? 'desc' : 'asc' };
  const first = key === 'lastActive' ? 'desc' : 'asc';
  return current.direction === first ? { key, direction: first === 'asc' ? 'desc' : 'asc' } : null;
}

/**
 * A compact time since an instant, as in the reference: `now`, `12m`, `1h`, `2d`.
 *
 * @param at - ISO timestamp, or null.
 * @param now - Current time in milliseconds.
 * @returns The label, or `Never` without a timestamp.
 */
export function sinceLabel(at: string | null, now: number): string {
  if (at === null) return 'Never';
  const seconds = Math.max(0, Math.floor((now - Date.parse(at)) / 1000));
  if (seconds < 60) return 'now';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 60) return `${days}d`;
  return `${Math.floor(days / 30)}mo`;
}

/** Status hues of the avatar initials, from theme.css. */
const AVATAR_HUES = ['pink', 'blue', 'green', 'violet', 'orange'] as const;

/** One avatar hue. */
export type AvatarHue = (typeof AVATAR_HUES)[number];

/**
 * A stable hue for a member's initial avatar.
 *
 * @param seed - The account id or email.
 * @returns A status hue.
 */
export function avatarHue(seed: string): AvatarHue {
  let hash = 0;
  for (const char of seed) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return AVATAR_HUES[hash % AVATAR_HUES.length] ?? 'blue';
}
