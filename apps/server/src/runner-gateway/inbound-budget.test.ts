import { describe, expect, it } from 'vitest';
import { InboundBudget } from './inbound-budget.js';

const limits = { connectionBytes: 100, connectionFrames: 3, totalBytes: 150, totalFrames: 5 };

describe('InboundBudget', () => {
  it('stops a connection at its byte limit and reads it again below', () => {
    const budget = new InboundBudget(limits);
    const hold = budget.open();
    budget.take(hold, 99);
    expect(budget.allows(hold)).toBe(true);
    budget.take(hold, 1);
    expect(budget.allows(hold)).toBe(false);
    budget.give(hold, 1);
    expect(budget.allows(hold)).toBe(true);
  });

  it('keeps a frame larger than the limit, then stops the connection', () => {
    const budget = new InboundBudget(limits);
    const hold = budget.open();
    budget.take(hold, 1000);
    expect(hold).toEqual({ bytes: 1000, frames: 1 });
    expect(budget.allows(hold)).toBe(false);
    budget.give(hold, 1000);
    expect(budget.allows(hold)).toBe(true);
    expect(budget.usage()).toEqual({ bytes: 0, frames: 0 });
  });

  it('stops a connection at its frame limit', () => {
    const budget = new InboundBudget(limits);
    const hold = budget.open();
    budget.take(hold, 1);
    budget.take(hold, 1);
    expect(budget.allows(hold)).toBe(true);
    budget.take(hold, 1);
    expect(budget.allows(hold)).toBe(false);
  });

  it('stops every connection with frames waiting while the server-wide bytes or frames are spent', () => {
    const budget = new InboundBudget(limits);
    const busy = budget.open();
    const other = budget.open();
    const third = budget.open();
    budget.take(busy, 90);
    budget.take(other, 60);
    expect(budget.totalAllows()).toBe(false);
    expect(budget.allows(other)).toBe(false);
    // One with nothing waiting is still read, a frame at a time.
    expect(budget.allows(third)).toBe(true);
    budget.take(third, 1);
    expect(budget.allows(third)).toBe(false);
    budget.give(third, 1);
    budget.give(busy, 90);
    expect(budget.allows(other)).toBe(true);

    budget.take(busy, 1);
    budget.take(busy, 1);
    budget.take(third, 1);
    budget.take(third, 1);
    expect(budget.usage()).toEqual({ bytes: 64, frames: 5 });
    expect(budget.totalAllows()).toBe(false);
    budget.give(third, 1);
    expect(budget.totalAllows()).toBe(true);
  });
});
