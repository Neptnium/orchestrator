import { describe, expect, it } from 'vitest';
import { usageInsights } from '../../../test/fixtures/v2/admin-usage/data';
import {
  breakdownCsv,
  chartColumns,
  csvCell,
  formatUsd,
  initialUsageView,
  limitUses,
  niceMax,
  rangeError,
  sortRows,
  usageQueryOf,
} from './model';

const row = (id: string, name: string, input: number, turns: number) => ({
  id,
  name,
  inputTokens: String(input),
  outputTokens: '0',
  cacheReadTokens: '0',
  cacheWriteTokens: '0',
  turns: String(turns),
  requests: '0',
  estimatedUsd: null,
});

describe('usage model', () => {
  it('sends a preset or the custom dates with the filters', () => {
    const state = initialUsageView();
    expect(usageQueryOf(state)).toEqual({ preset: '30d', stackBy: 'provider' });
    expect(
      usageQueryOf({
        ...state,
        period: 'custom',
        from: '2026-12-01',
        to: '2026-12-03',
        filters: { memberId: 'm' },
      }),
    ).toEqual({ from: '2026-12-01', to: '2026-12-03', stackBy: 'provider', memberId: 'm' });
  });

  it('validates custom ranges', () => {
    const custom = { ...initialUsageView(), period: 'custom' as const };
    expect(rangeError({ ...custom, from: '', to: '' })).toBe('Choose a start and an end date.');
    expect(rangeError({ ...custom, from: '2026-12-02', to: '2026-12-01' })).toMatch(/after/);
    expect(rangeError({ ...custom, from: '2025-01-01', to: '2026-12-01' })).toMatch(/366/);
    expect(rangeError({ ...custom, from: '2026-12-01', to: '2026-12-01' })).toBeNull();
  });

  it('sorts by a column, breaking ties by id', () => {
    const rows = [row('b', 'Beta', 10, 1), row('a', 'alpha', 10, 3), row('c', 'Gamma', 30, 2)];
    expect(sortRows(rows, { key: 'tokens', direction: 'descending' }).map(({ id }) => id)).toEqual([
      'c',
      'a',
      'b',
    ]);
    expect(sortRows(rows, { key: 'name', direction: 'ascending' }).map(({ id }) => id)).toEqual([
      'a',
      'b',
      'c',
    ]);
    expect(sortRows(rows, { key: 'turns', direction: 'ascending' }).map(({ id }) => id)).toEqual([
      'b',
      'c',
      'a',
    ]);
  });

  it('exports the current table as spreadsheet-safe CSV', () => {
    expect(csvCell('=SUM(A1)')).toBe(`"'=SUM(A1)"`);
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell(null)).toBe('');
    const csv = breakdownCsv('members', [{ ...row('id-1', '+cmd', 5, 1), sessions: '2' }]);
    expect(csv.split('\r\n')).toEqual([
      'member,id,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,turns,gateway_requests,sessions,estimated_usd',
      `"'+cmd",id-1,5,0,0,0,1,0,2,`,
      '',
    ]);
  });

  it('pivots the series into stacked columns with empty buckets', () => {
    const insights = usageInsights({ from: '2026-12-01', to: '2026-12-05' });
    const { columns, max } = chartColumns(insights, 'tokens');
    expect(columns.map(({ label }) => label)).toEqual([
      'Dec 1',
      'Dec 2',
      'Dec 3',
      'Dec 4',
      'Dec 5',
    ]);
    expect(columns[4]?.total).toBe(0);
    expect(max).toBe(Math.max(...columns.map(({ total }) => total)));
    expect(columns.reduce((total, column) => total + column.total, 0)).toBe(
      Number(insights.totals.inputTokens) + Number(insights.totals.outputTokens),
    );
    expect(niceMax(0)).toBe(1);
    expect(niceMax(730_000)).toBe(1_000_000);
    expect(niceMax(1_200)).toBe(2_000);
  });

  it('lists configured limits, most used first', () => {
    const target = usageInsights({ preset: '30d' }).targets.find(
      ({ scope }) => scope === 'organization',
    );
    if (target === undefined) throw new Error('Missing organization target');
    expect(limitUses(target)).toEqual([
      expect.objectContaining({ window: 'month', unit: 'usd', limit: 500 }),
    ]);
    expect(formatUsd(0.004)).toBe('<$0.01');
    expect(formatUsd(1234.5)).toBe('$1,235');
    expect(formatUsd(null)).toBe('—');
  });
});
