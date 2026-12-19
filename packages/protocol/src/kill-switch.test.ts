import { describe, expect, it } from 'vitest';
import {
  EngageKillSwitchRequestSchema,
  MAX_KILL_SWITCH_REASON_LENGTH,
  killSwitchImpactPath,
  killSwitchMessage,
  killSwitchPath,
} from './kill-switch.js';

describe('kill switch', () => {
  it('quotes the admin, the UTC minute and the reason in refusals', () => {
    expect(killSwitchMessage('Ada', '2026-12-19T09:05:42.123Z', 'Rotating a key')).toBe(
      'Stopped by Ada at 2026-12-19 09:05 UTC: Rotating a key',
    );
    expect(killSwitchMessage('Ada', '2026-12-19T23:59:59+02:00', null)).toBe(
      'Stopped by Ada at 2026-12-19 21:59 UTC',
    );
  });

  it('trims the reason and treats a blank one as none', () => {
    expect(
      EngageKillSwitchRequestSchema.parse({ confirmName: 'Acme', reason: '  Leak  ' }),
    ).toEqual({ confirmName: 'Acme', reason: 'Leak' });
    expect(EngageKillSwitchRequestSchema.parse({ confirmName: 'Acme', reason: '   ' })).toEqual({
      confirmName: 'Acme',
      reason: null,
    });
    expect(EngageKillSwitchRequestSchema.parse({ confirmName: 'Acme' }).reason).toBeNull();
    expect(
      EngageKillSwitchRequestSchema.safeParse({
        confirmName: 'Acme',
        reason: 'x'.repeat(MAX_KILL_SWITCH_REASON_LENGTH + 1),
      }).success,
    ).toBe(false);
  });

  it('builds its paths under the organization', () => {
    expect(killSwitchPath('org')).toBe('/api/organizations/org/kill-switch');
    expect(killSwitchImpactPath('org')).toBe('/api/organizations/org/kill-switch/impact');
  });
});
