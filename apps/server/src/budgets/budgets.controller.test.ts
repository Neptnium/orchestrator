import type { BudgetUsage, Me } from '@app/protocol';
import { describe, expect, it, vi } from 'vitest';
import type { AuditService } from '../audit/audit.service.js';
import { BudgetsController } from './budgets.controller.js';
import type { BudgetsService } from './budgets.service.js';

const organization = '00000018-0000-4000-8000-000000000001';
const report: BudgetUsage = {
  rates: null,
  timeZone: 'UTC',
  groupBy: 'scope',
  rows: [
    {
      date: '2026-12-01',
      scope: 'organization',
      id: organization,
      label: '=Team',
      inputTokens: '60',
      outputTokens: '40',
      turns: '1',
      requests: '0',
      estimatedUsd: null,
    },
  ],
  breakdown: [],
  plans: [],
  facets: { models: [], accounts: [] },
  targets: [],
};

describe('BudgetsController.export', () => {
  it('asks for no filter choices, so an unfiltered scope export stays on the rollups', async () => {
    const read = vi.fn<BudgetsService['report']>().mockResolvedValue(report);
    const controller = new BudgetsController(
      { report: read } as unknown as BudgetsService,
      {} as AuditService,
    );
    const user = { id: '00000001-0000-4000-8000-000000000001' } as Me;
    const csv = await controller.export(user, organization, { month: '2026-12' });
    expect(read).toHaveBeenCalledWith(
      user,
      organization,
      expect.objectContaining({ month: '2026-12', groupBy: 'scope' }),
      { facets: false },
    );
    expect(csv.split('\r\n')).toEqual([
      'date,scope,id,label,input_tokens,output_tokens,turns,gateway_requests,estimated_usd',
      `2026-12-01,organization,${organization},"'=Team",60,40,1,0,`,
      '',
    ]);
  });
});
