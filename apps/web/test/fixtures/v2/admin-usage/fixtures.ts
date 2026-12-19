import {
  AGENT_DRIVER_IDS,
  type AgentDriverId,
  type UsageInsightsQueryInput,
  UsageInsightsSchema,
  UsageLimitStatusSchema,
  USAGE_PRESETS,
  type UsagePreset,
  USAGE_STACKS,
  type UsageStack,
} from '@app/protocol';
import type { FixtureContribution } from '../contracts.ts';
import { error, json, noContent } from '../responses.ts';
import { longInsightsRecords, usageInsights } from './data.ts';

/** States of the organization usage insights mock. */
export type UsageInsightsState = 'empty' | 'error' | 'long';

/** States of the composer's usage limit warning. */
export type UsageLimitBannerState = 'warning' | 'exceeded';

declare module '../contracts.ts' {
  interface MockApiOptions {
    /** Usage insights state; the sample month by default. */
    usageInsights?: UsageInsightsState;
    /** Composer warning about a usage limit; none by default. */
    usageLimitBanner?: UsageLimitBannerState;
  }
}

/**
 * Reads the insights query from the mock request's search parameters.
 * @param params - Search parameters.
 * @returns The query input.
 */
export function insightsMockQuery(params: URLSearchParams): UsageInsightsQueryInput {
  const value = (key: string) => params.get(key) ?? undefined;
  const preset = value('preset');
  const stackBy = value('stackBy');
  const provider = value('provider');
  return {
    ...(USAGE_PRESETS.includes(preset as UsagePreset) ? { preset: preset as UsagePreset } : {}),
    ...(value('from') === undefined ? {} : { from: value('from') }),
    ...(value('to') === undefined ? {} : { to: value('to') }),
    ...(USAGE_STACKS.includes(stackBy as UsageStack) ? { stackBy: stackBy as UsageStack } : {}),
    ...(value('projectId') === undefined ? {} : { projectId: value('projectId') }),
    ...(value('memberId') === undefined ? {} : { memberId: value('memberId') }),
    ...(value('accountId') === undefined ? {} : { accountId: value('accountId') }),
    ...(AGENT_DRIVER_IDS.includes(provider as AgentDriverId)
      ? { provider: provider as AgentDriverId }
      : {}),
    ...(value('model') === undefined ? {} : { model: value('model') }),
  };
}

/** The composer's warning, near or at a daily agent account limit. */
export function limitStatus(state: UsageLimitBannerState) {
  return UsageLimitStatusSchema.parse({
    limits: [
      {
        scope: 'agent_account',
        label: 'Team API key',
        window: 'day',
        unit: 'tokens',
        used: state === 'exceeded' ? '1000000' : '860000',
        limit: '1000000',
        percent: state === 'exceeded' ? 100 : 86,
        exceeded: state === 'exceeded',
        resetsAt: '2026-12-12T00:00:00Z',
      },
    ],
  });
}

export default {
  routes: [
    {
      method: 'GET',
      path: /^\/api\/organizations\/[^/]+\/usage\/insights$/,
      respond: ({ searchParams }, options) => {
        if (options.usageInsights === 'error')
          return error(503, 'Service Unavailable', 'The usage report is temporarily unavailable');
        const query = insightsMockQuery(searchParams);
        if (options.usageInsights === 'empty') return json(200, usageInsights(query, []));
        return json(
          200,
          usageInsights(query, options.usageInsights === 'long' ? longInsightsRecords : undefined),
        );
      },
    },
    {
      method: 'PUT',
      path: /^\/api\/organizations\/[^/]+\/usage\/limits\/[^/]+\/[^/]+$/,
      respond: () => noContent(),
    },
    {
      method: 'GET',
      path: /^\/api\/sessions\/[^/]+\/usage-limits$/,
      respond: (_request, options) =>
        json(
          200,
          options.usageLimitBanner === undefined
            ? { limits: [] }
            : limitStatus(options.usageLimitBanner),
        ),
    },
  ],
  samples: [
    {
      name: 'usage insights, last 30 days by provider',
      schema: UsageInsightsSchema,
      value: usageInsights({ preset: '30d' }),
    },
    {
      name: 'usage insights, one day by member',
      schema: UsageInsightsSchema,
      value: usageInsights({ from: '2026-12-08', to: '2026-12-08', stackBy: 'member' }),
    },
    {
      name: 'usage insights, long names',
      schema: UsageInsightsSchema,
      value: usageInsights({ preset: 'month', stackBy: 'model' }, longInsightsRecords),
    },
    {
      name: 'usage insights, empty',
      schema: UsageInsightsSchema,
      value: usageInsights({ preset: 'today' }, []),
    },
    {
      name: 'usage limit warning',
      schema: UsageLimitStatusSchema,
      value: limitStatus('warning'),
    },
  ],
} satisfies FixtureContribution;
