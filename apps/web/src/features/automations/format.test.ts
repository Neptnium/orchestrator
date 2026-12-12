import { describe, expect, it } from 'vitest';
import { describeSchedule } from './format';

describe('schedule wording', () => {
  it.each([
    ['0 6 * * *', 'At 06:00 daily'],
    ['0 9 * * 1-5', 'At 09:00 on weekdays'],
    ['*/15 * * * *', 'Every 15 minutes'],
    ['0 */6 * * *', 'Every 6 hours'],
    ['0 14 12 1,3 5', 'At 14:00 on days 12 of the month or Fri in Jan, Mar'],
    ['0 10 * * 7', 'At 10:00 on Sun'],
    ['0 9 12 * 0-6', 'At 09:00 daily'],
    ['0 9 1-31 * 1-5', 'At 09:00 daily'],
    ['0 9 31 2 0-6', 'At 09:00 in Feb'],
    ['@daily', 'Custom schedule'],
  ])('describes %s', (cron, description) => {
    expect(describeSchedule(cron)).toBe(description);
  });
});
