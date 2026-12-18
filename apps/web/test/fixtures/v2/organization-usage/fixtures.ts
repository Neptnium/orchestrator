import { BudgetUsageGroupSchema, BudgetUsageSchema } from '@app/protocol';
import type { FixtureContribution } from '../contracts.ts';
import { error, json } from '../responses.ts';
import {
  longUsageRecords,
  type UsageMockQuery,
  usageMonth,
  usageRecords,
  usageReport,
} from './data.ts';

/** States of the organization usage mock. */
export type OrganizationUsageState = 'empty' | 'error' | 'long';

declare module '../contracts.ts' {
  interface MockApiOptions {
    /** Organization usage report state; the sample month by default. */
    organizationUsage?: OrganizationUsageState;
  }
}

/**
 * Reads the report query from the mock request's search parameters.
 * @param params - Search parameters.
 * @returns The query, with the server's defaults.
 */
export function usageMockQuery(params: URLSearchParams): UsageMockQuery {
  const period = params.get('period');
  return {
    month: params.get('month') ?? usageMonth,
    period: period === 'day' ? 'day' : 'month',
    groupBy: BudgetUsageGroupSchema.catch('scope').parse(params.get('groupBy') ?? 'scope'),
    projectId: params.get('projectId'),
    memberId: params.get('memberId'),
    model: params.get('model'),
    accountId: params.get('accountId'),
  };
}

const sampleQuery = usageMockQuery(new URLSearchParams({ month: usageMonth }));

export default {
  routes: [
    {
      method: 'GET',
      path: /^\/api\/organizations\/[^/]+\/usage$/,
      respond: ({ searchParams }, options) => {
        if (options.organizationUsage === 'error')
          return error(503, 'Service Unavailable', 'The usage report is temporarily unavailable');
        const query = usageMockQuery(searchParams);
        if (options.organizationUsage === 'empty') return json(200, usageReport(query, []));
        return json(
          200,
          usageReport(
            query,
            options.organizationUsage === 'long' ? longUsageRecords : usageRecords,
          ),
        );
      },
    },
  ],
  samples: [
    {
      name: 'organization usage by scope',
      schema: BudgetUsageSchema,
      value: usageReport(sampleQuery),
    },
    {
      name: 'organization usage by model, per day',
      schema: BudgetUsageSchema,
      value: usageReport({ ...sampleQuery, groupBy: 'model', period: 'day' }),
    },
    {
      name: 'organization usage by account, with plan limits',
      schema: BudgetUsageSchema,
      value: usageReport({ ...sampleQuery, groupBy: 'account' }),
    },
    {
      name: 'organization usage, long names',
      schema: BudgetUsageSchema,
      value: usageReport({ ...sampleQuery, groupBy: 'model' }, longUsageRecords),
    },
  ],
} satisfies FixtureContribution;
