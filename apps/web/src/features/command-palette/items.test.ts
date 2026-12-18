import { describe, expect, it } from 'vitest';
import {
  arrangeResults,
  flattenGroups,
  moveSelection,
  type PaletteGroupId,
  type PaletteItem,
} from './items';

/**
 * A palette item for a test.
 *
 * @param group - Its group.
 * @param title - Its title.
 * @param extra - Other fields.
 * @returns The item.
 */
function item(group: PaletteGroupId, title: string, extra: Partial<PaletteItem> = {}): PaletteItem {
  return { id: `${group}:${title}`, group, title, run: () => undefined, ...extra };
}

const items: PaletteItem[] = [
  item('navigation', 'Home'),
  item('actions', 'New chat'),
  item('actions', 'Sign out', { keywords: ['log out', 'logout'] }),
  item('recent', 'Fix the login'),
  item('sessions', 'Fix the login'),
  item('sessions', 'Login form'),
  item('settings', 'Account', { subtitle: 'Settings' }),
  item('archived', 'Old login experiment'),
];

describe('arrangeResults', () => {
  it('lists recents, actions and navigation for an empty query, in group order', () => {
    const groups = arrangeResults(items, '');
    expect(groups.map((group) => group.id)).toEqual(['recent', 'actions', 'navigation']);
    expect(groups[1]?.entries.map((entry) => entry.item.title)).toEqual(['New chat', 'Sign out']);
  });

  it('searches sessions, settings and archived sessions, and drops recents', () => {
    const groups = arrangeResults(items, 'login');
    expect(groups.map((group) => group.id)).toEqual(['sessions', 'archived']);
    // The title match of the shorter title comes first within the group.
    expect(groups[0]?.entries.map((entry) => entry.item.title)).toEqual([
      'Login form',
      'Fix the login',
    ]);
  });

  it('finds an action by a keyword, and highlights the title only', () => {
    const [sessions] = arrangeResults(items, 'login');
    expect(sessions?.entries[0]?.spans).toEqual([{ start: 0, end: 5 }]);
    const [actions] = arrangeResults(items, 'logout');
    expect(actions?.entries.map((entry) => entry.item.title)).toEqual(['Sign out']);
    expect(actions?.entries[0]?.spans).toEqual([]);
  });

  it('caps each group and leaves out empty ones', () => {
    const many = Array.from({ length: 20 }, (_, index) => item('sessions', `Session ${index}`));
    const groups = arrangeResults(many, 'session');
    expect(groups).toHaveLength(1);
    expect(groups[0]?.entries).toHaveLength(8);
    expect(arrangeResults(many, '')).toEqual([]);
    expect(arrangeResults(items, 'zzzz')).toEqual([]);
  });

  it('flattens groups in keyboard order', () => {
    const titles = flattenGroups(arrangeResults(items, 'login')).map((entry) => entry.item.id);
    expect(titles).toEqual([
      'sessions:Login form',
      'sessions:Fix the login',
      'archived:Old login experiment',
    ]);
  });
});

describe('moveSelection', () => {
  it('wraps at both ends and is stable without rows', () => {
    expect(moveSelection(0, 1, 3)).toBe(1);
    expect(moveSelection(2, 1, 3)).toBe(0);
    expect(moveSelection(0, -1, 3)).toBe(2);
    expect(moveSelection(0, 1, 0)).toBe(0);
  });
});
