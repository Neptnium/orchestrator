import { describe, expect, it } from 'vitest';
import { reportDeliveryAt } from './report-schedule.js';

const time = (seconds: number) => new Date(seconds * 1000);
const checkpoint = { sessionId: 'one', state: 'checkpoint', createdAt: time(0) } as const;
const done = { sessionId: 'one', state: 'done', createdAt: time(30) } as const;

describe('report settlement', () => {
  it('gives informational reports an hour and delivers a blocked report immediately', () => {
    expect(reportDeliveryAt([checkpoint], [])).toBe(3_600_000);
    expect(reportDeliveryAt([checkpoint, { ...done, state: 'blocked' }], [])).toBe(30_000);
  });

  it('waits for working siblings while bounding settlement by the first done report', () => {
    expect(
      reportDeliveryAt(
        [checkpoint, done, { ...done, createdAt: time(40) }],
        [{ id: 'two', working: true, changedAt: time(0) }],
      ),
    ).toBe(330_000);
  });

  it('debounces from the latest completion or settled sibling activity', () => {
    expect(
      reportDeliveryAt(
        [checkpoint, done, { ...done, createdAt: time(42) }],
        [
          { id: 'one', working: true, changedAt: time(50) },
          { id: 'two', working: false, changedAt: time(60) },
        ],
      ),
    ).toBe(75_000);
  });
});
