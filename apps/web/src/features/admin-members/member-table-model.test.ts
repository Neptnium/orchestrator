import { describe, expect, it } from 'vitest';
import { account } from '../../../test/fixtures/v2/auth/account';
import {
  organizationAccount,
  sampleInvitation,
} from '../../../test/fixtures/v2/organizations/data';
import { richRoster } from './fixtures';
import { memberRows, nextSort, sinceLabel } from './member-table-model';

const roster = richRoster(organizationAccount());
const all = { query: '', role: 'all', team: 'all', view: 'active' } as const;

describe('member table model', () => {
  it('appends pending invitations and drops the others', () => {
    const rows = memberRows(
      roster,
      [sampleInvitation, { ...sampleInvitation, id: account.id, status: 'revoked' }],
      all,
      null,
    );
    expect(rows).toHaveLength(roster.length + 1);
    expect(rows.at(-1)?.kind).toBe('invitation');
  });

  it('filters members without a team and sorts by running agents', () => {
    expect(memberRows(roster, [], { ...all, team: 'none' }, null)).toHaveLength(0);
    const rows = memberRows(roster, [], all, { key: 'agents', direction: 'desc' });
    expect(rows[0]?.kind === 'member' && rows[0].member.runningSessions).toBe(4);
  });

  it('cycles a column through ascending, descending and the default order', () => {
    const first = nextSort(null, 'name');
    expect(first).toEqual({ key: 'name', direction: 'asc' });
    const second = nextSort(first, 'name');
    expect(second).toEqual({ key: 'name', direction: 'desc' });
    expect(nextSort(second, 'name')).toBeNull();
    expect(nextSort(null, 'lastActive')).toEqual({ key: 'lastActive', direction: 'desc' });
  });

  it('formats compact times since an instant', () => {
    const now = Date.parse('2026-12-19T12:00:00Z');
    expect(sinceLabel(null, now)).toBe('Never');
    expect(sinceLabel('2026-12-19T11:59:30Z', now)).toBe('now');
    expect(sinceLabel('2026-12-19T11:48:00Z', now)).toBe('12m');
    expect(sinceLabel('2026-12-19T09:00:00Z', now)).toBe('3h');
    expect(sinceLabel('2026-12-17T12:00:00Z', now)).toBe('2d');
  });
});
