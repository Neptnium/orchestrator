import { describe, expect, it } from 'vitest';
import { matchItem, matchWord, mergeSpans, queryWords, rankItems } from './search';

describe('matchWord', () => {
  it('ranks whole text over prefix over word start over substring over subsequence', () => {
    const exact = matchWord('board', 'Board')?.score ?? 0;
    const prefix = matchWord('boa', 'Board')?.score ?? 0;
    const wordStart = matchWord('boa', 'Alpha board')?.score ?? 0;
    const substring = matchWord('oar', 'Board')?.score ?? 0;
    const subsequence = matchWord('brd', 'Board')?.score ?? 0;
    expect([exact, prefix, wordStart, substring, subsequence]).toEqual(
      [...[exact, prefix, wordStart, substring, subsequence]].sort((a, b) => b - a),
    );
    expect(subsequence).toBeGreaterThan(0);
  });

  it('returns the spans of the match', () => {
    expect(matchWord('proj', 'My Projects')?.spans).toEqual([{ start: 3, end: 7 }]);
    expect(matchWord('prjs', 'Projects')?.spans).toEqual([
      { start: 0, end: 2 },
      { start: 3, end: 4 },
      { start: 7, end: 8 },
    ]);
  });

  it('does not match letters out of order, nor short subsequences', () => {
    expect(matchWord('tcejorp', 'Projects')).toBeNull();
    expect(matchWord('pj', 'Projects')).toBeNull();
  });

  it('treats a camelCase or separator boundary as a word start', () => {
    const camel = matchWord('bar', 'fooBar')?.score ?? 0;
    const inside = matchWord('oba', 'fooBar')?.score ?? 0;
    expect(camel).toBeGreaterThan(inside);
    expect(matchWord('run', 'elf-run')?.score).toBeGreaterThan(
      matchWord('lf-', 'elf-run')?.score ?? 0,
    );
  });
});

describe('matchItem', () => {
  it('needs every word of the query to match', () => {
    expect(matchItem('alpha board', { title: 'Alpha board' })).not.toBeNull();
    expect(matchItem('alpha missing', { title: 'Alpha board' })).toBeNull();
  });

  it('finds an item by subtitle or keyword, below a title match', () => {
    const byTitle = matchItem('logout', { title: 'Logout' });
    const byKeyword = matchItem('logout', { title: 'Sign out', keywords: ['logout'] });
    expect(byKeyword).not.toBeNull();
    expect(byKeyword?.spans).toEqual([]);
    expect(byTitle?.score ?? 0).toBeGreaterThan(byKeyword?.score ?? 0);
    expect(matchItem('settings', { title: 'Account', subtitle: 'Settings' })).not.toBeNull();
  });

  it('matches everything for an empty query', () => {
    expect(matchItem('   ', { title: 'Anything' })).toEqual({ score: 0, spans: [] });
  });

  it('merges the spans of several words', () => {
    expect(matchItem('al bo', { title: 'Alpha board' })?.spans).toEqual([
      { start: 0, end: 2 },
      { start: 6, end: 8 },
    ]);
    expect(
      mergeSpans([
        { start: 2, end: 4 },
        { start: 0, end: 2 },
        { start: 3, end: 6 },
      ]),
    ).toEqual([{ start: 0, end: 6 }]);
  });

  it('prefers the shorter title for the same match', () => {
    const short = matchItem('plan', { title: 'Plan' });
    const long = matchItem('plan', { title: 'Plan the whole migration' });
    expect(short?.score ?? 0).toBeGreaterThan(long?.score ?? 0);
  });
});

describe('rankItems', () => {
  const items = [
    { title: 'Archived sessions' },
    { title: 'Settings: Agent accounts' },
    { title: 'Account' },
    { title: 'Accounts and tokens' },
  ];
  const rank = (query: string): string[] =>
    rankItems(query, items, (item) => item).map(({ item }) => item.title);

  it('puts the best match first and drops non-matches', () => {
    expect(rank('account')).toEqual(['Account', 'Accounts and tokens', 'Settings: Agent accounts']);
    expect(rank('zzz')).toEqual([]);
  });

  it('keeps the original order for an empty query and for ties', () => {
    expect(rank('')).toEqual(items.map((item) => item.title));
    expect(
      rankItems('x', [{ title: 'Ax' }, { title: 'Bx' }], (item) => item).map(
        ({ item }) => item.title,
      ),
    ).toEqual(['Ax', 'Bx']);
  });

  it('splits a query on any whitespace', () => {
    expect(queryWords('  Alpha \t Board ')).toEqual(['alpha', 'board']);
  });
});
