import { SANDBOX_STATUSES } from '@app/protocol';
import { expect, it } from 'vitest';
import { activityWithSandbox } from './worker-report-store.js';

it.each(['idle_stopping', 'sleeping'] as const)(
  'shows idle during normal sandbox sleep (%s)',
  (status) => {
    expect(activityWithSandbox('idle', status, false, null, Date.now())).toBe('idle');
  },
);

it('distinguishes an explicit stop from normal sandbox sleep', () => {
  expect(activityWithSandbox('idle', 'stopping', false, null, Date.now())).toBe('stopping');
});

it.each(SANDBOX_STATUSES)('preserves the event log failure when its sandbox is %s', (status) => {
  expect(activityWithSandbox('failed', status, false, null, Date.now())).toBe('failed');
});
