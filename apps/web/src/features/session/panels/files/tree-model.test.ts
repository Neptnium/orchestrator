import type { WorkspaceEntry, WorkspaceListing } from '@app/protocol';
import { describe, expect, it } from 'vitest';
import {
  buildTreeRows,
  directoryRowIndex,
  typeAheadIndex,
  type DirectoryState,
  type TreeRow,
} from './tree-model';

/**
 * A directory entry.
 *
 * @param name - Name.
 * @param git - Git state.
 * @returns The entry.
 */
function d(name: string, git: WorkspaceEntry['git'] = 'clean'): WorkspaceEntry {
  return { name, type: 'directory', size: null, git };
}

/**
 * A file entry.
 *
 * @param name - Name.
 * @param git - Git state.
 * @returns The entry.
 */
function f(name: string, git: WorkspaceEntry['git'] = 'clean'): WorkspaceEntry {
  return { name, type: 'file', size: 10, git };
}

/**
 * Builds a lookup from listings by path.
 *
 * @param listings - Entries by directory path, or a state.
 * @returns The lookup.
 */
function lookupOf(listings: Record<string, WorkspaceEntry[] | DirectoryState>) {
  return (path: string): DirectoryState | undefined => {
    const value = listings[path];
    if (value === undefined) return undefined;
    if (!Array.isArray(value)) return value;
    const listing: WorkspaceListing = { path, entries: value, truncated: false };
    return { status: 'ready', listing };
  };
}

/**
 * Describes rows compactly: indent, kind or name, and `+`/`-` for open/closed directories.
 *
 * @param rows - Rows.
 * @returns One string per row.
 */
function describe_(rows: readonly TreeRow[]): string[] {
  return rows.map((row) => {
    const indent = '  '.repeat(row.depth);
    if (row.kind !== 'entry') return `${indent}(${row.kind})`;
    const sign = row.isDirectory ? (row.expanded ? '-' : '+') : ' ';
    return `${indent}${sign}${row.entry.name}`;
  });
}

const WORKSPACE = {
  '': [d('challenges', 'modified'), d('tools'), f('README.md', 'modified'), f('game.toml')],
  challenges: [d('osint_speed-trap'), d('stego_cropped-out'), f('IDEAS.md', 'new')],
  'challenges/osint_speed-trap': [f('challenge.toml'), f('README.md')],
  tools: [f('checker.py')],
};

describe('buildTreeRows', () => {
  it('shows the root and the expanded directories, with positions', () => {
    const { rows, matches } = buildTreeRows({
      lookup: lookupOf(WORKSPACE),
      expanded: new Set(['challenges', 'challenges/osint_speed-trap']),
      filter: '',
    });
    expect(describe_(rows)).toEqual([
      '-challenges',
      '  -osint_speed-trap',
      '     challenge.toml',
      '     README.md',
      '  +stego_cropped-out',
      '   IDEAS.md',
      '+tools',
      ' README.md',
      ' game.toml',
    ]);
    expect(matches).toBeNull();
    const ideas = rows[5];
    expect(ideas).toMatchObject({ path: 'challenges/IDEAS.md', depth: 1, position: 3, setSize: 3 });
    expect(rows[0]).toMatchObject({ position: 1, setSize: 4, parent: '' });
  });

  it('shows loading, error, empty and truncated rows inside directories', () => {
    const { rows } = buildTreeRows({
      lookup: lookupOf({
        '': {
          status: 'ready',
          listing: { path: '', entries: [d('a'), d('b'), d('c')], truncated: true },
        },
        a: { status: 'loading' },
        b: { status: 'error', error: new Error('boom') },
        c: [],
      }),
      expanded: new Set(['a', 'b', 'c']),
      filter: '',
    });
    expect(describe_(rows)).toEqual([
      '-a',
      '  (loading)',
      '-b',
      '  (error)',
      '-c',
      '  (empty)',
      '(truncated)',
    ]);
    // A directory expanded but never requested is loading too.
    const fresh = buildTreeRows({
      lookup: lookupOf({ '': WORKSPACE[''] }),
      expanded: new Set(['tools']),
      filter: '',
    });
    expect(describe_(fresh.rows).slice(1, 3)).toEqual(['-tools', '  (loading)']);
  });

  it('has no rows until the root is loaded', () => {
    expect(buildTreeRows({ lookup: lookupOf({}), expanded: new Set(), filter: '' }).rows).toEqual(
      [],
    );
  });

  it('filters loaded entries by path, opening the directories that lead to them', () => {
    const { rows, matches } = buildTreeRows({
      lookup: lookupOf(WORKSPACE),
      // osint_speed-trap is loaded but collapsed: the filter still searches it.
      expanded: new Set(),
      filter: '  README ',
    });
    expect(describe_(rows)).toEqual([
      '-challenges',
      '  -osint_speed-trap',
      '     README.md',
      ' README.md',
    ]);
    expect(matches).toBe(2);
  });

  it('matches directory paths, and never searches directories that are not loaded', () => {
    const byFolder = buildTreeRows({
      lookup: lookupOf(WORKSPACE),
      expanded: new Set(),
      filter: 'speed-trap/',
    });
    expect(describe_(byFolder.rows)).toEqual([
      '-challenges',
      '  -osint_speed-trap',
      '     challenge.toml',
      '     README.md',
    ]);
    // stego_cropped-out was never listed: it matches by name, shown closed.
    const unloaded = buildTreeRows({
      lookup: lookupOf(WORKSPACE),
      expanded: new Set(),
      filter: 'cropped',
    });
    expect(describe_(unloaded.rows)).toEqual(['-challenges', '  +stego_cropped-out']);
    expect(unloaded.matches).toBe(1);
    const none = buildTreeRows({ lookup: lookupOf(WORKSPACE), expanded: new Set(), filter: 'zzz' });
    expect(none.rows).toEqual([]);
    expect(none.matches).toBe(0);
  });
});

describe('tree keyboard helpers', () => {
  const { rows } = buildTreeRows({
    lookup: lookupOf(WORKSPACE),
    expanded: new Set(['challenges']),
    filter: '',
  });
  // -challenges, +osint_speed-trap, +stego_cropped-out, IDEAS.md, +tools, README.md, game.toml

  it('finds the row of a directory', () => {
    expect(directoryRowIndex(rows, 'challenges')).toBe(0);
    expect(directoryRowIndex(rows, '')).toBe(-1);
    expect(directoryRowIndex(rows, 'nope')).toBe(-1);
  });

  it('type-ahead jumps to the next name, cycles on a repeated letter and wraps', () => {
    expect(typeAheadIndex(rows, 0, 'r')).toBe(5);
    expect(typeAheadIndex(rows, 0, 's')).toBe(2);
    expect(typeAheadIndex(rows, 5, 'g')).toBe(6);
    expect(typeAheadIndex(rows, 6, 'c')).toBe(0);
    // A longer prefix keeps the current match.
    expect(typeAheadIndex(rows, 5, 're')).toBe(5);
    expect(typeAheadIndex(rows, 0, 'id')).toBe(3);
    expect(typeAheadIndex(rows, 0, 'xyz')).toBe(-1);
  });

  it('type-ahead cycles through the names starting with a repeated letter', () => {
    const flat = buildTreeRows({
      lookup: lookupOf({ '': [f('a1'), f('b1'), f('a2')] }),
      expanded: new Set(),
      filter: '',
    }).rows;
    expect(typeAheadIndex(flat, 0, 'a')).toBe(2);
    expect(typeAheadIndex(flat, 2, 'a')).toBe(0);
    expect(typeAheadIndex(flat, 0, 'aa')).toBe(2);
    expect(typeAheadIndex(flat, 0, 'a2')).toBe(2);
  });
});
