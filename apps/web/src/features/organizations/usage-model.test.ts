import { describe, expect, it } from 'vitest';
import { usageMonth, usageReport } from '../../../test/fixtures/v2/organization-usage/data';
import { usageItems } from './usage-model';

const query = {
  month: usageMonth,
  period: 'month',
  groupBy: 'scope',
  projectId: null,
  memberId: null,
  model: null,
  accountId: null,
} as const;

const tokens = (item: ReturnType<typeof usageItems>[number]) =>
  item.counters.inputTokens + item.counters.outputTokens;

describe('usageItems', () => {
  it('ranks project and member rows by tokens, not by the API label order', () => {
    const report = usageReport(query);
    // The API orders scope rows by label: put the smaller project first.
    const projects = report.rows.filter((row) => row.scope === 'project');
    const reordered = {
      ...report,
      rows: [...projects].sort((a, b) => Number(BigInt(a.inputTokens) - BigInt(b.inputTokens))),
    };
    const items = usageItems(reordered, 'project');
    expect(items).toHaveLength(2);
    expect(tokens(items[0]!)).toBeGreaterThan(tokens(items[1]!));
    expect(items[0]?.name).toBe('Checkout service');
  });

  it('keeps day rows in date order, largest first within a day', () => {
    const items = usageItems(usageReport({ ...query, period: 'day' }), 'member');
    for (let index = 1; index < items.length; index++) {
      const previous = items[index - 1]!;
      const current = items[index]!;
      expect(previous.date <= current.date).toBe(true);
      if (previous.date === current.date) expect(tokens(previous) >= tokens(current)).toBe(true);
    }
  });
});
