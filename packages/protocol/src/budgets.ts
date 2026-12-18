import { z } from 'zod';
import { AgentKeyProviderSchema } from './agent-support.js';
import { AgentDriverIdSchema, IdSchema, TimestampSchema } from './common.js';
import { UsageMeterSchema } from './usage.js';

/** Shared organization settings page for consumption and limits. */
export const BUDGETS_SETTINGS_PAGE_PATH = '/settings/organization/usage';

/** Scopes for an organization's accounting and limits. */
export const BudgetScopeSchema = z.enum(['organization', 'project', 'member']);

/** Scope for an organization's accounting and limits. */
export type BudgetScope = z.infer<typeof BudgetScopeSchema>;

/** Settings for a scope. Null removes the corresponding limit. */
export const BudgetLimitsSchema = z.strictObject({
  monthlyTokens: z.int().positive().nullable(),
  monthlyUsd: z.number().positive().max(1e9).nullable(),
  softPercent: z.int().min(1).max(99),
  concurrentSessions: z.int().min(0).max(1_000_000).nullable(),
  concurrentSandboxes: z.int().min(0).max(1_000_000).nullable(),
});

/** Settings for a scope. */
export type BudgetLimits = z.infer<typeof BudgetLimitsSchema>;

/** Default soft threshold for newly configured scopes. */
export const DEFAULT_BUDGET_SOFT_PERCENT = 80;

/** Organization-wide blended rates in USD per million input and output tokens. */
export const BudgetRatesSchema = z
  .strictObject({
    inputUsd: z.number().min(0).max(1e6),
    outputUsd: z.number().min(0).max(1e6),
  })
  .refine(({ inputUsd, outputUsd }) => inputUsd > 0 || outputUsd > 0);

/** Organization-wide blended rates for estimating cost. */
export type BudgetRates = z.infer<typeof BudgetRatesSchema>;

/** Replacement for one scope's settings. Rates are accepted on the organization scope only. */
export const UpdateBudgetSchema = BudgetLimitsSchema.extend({
  rates: BudgetRatesSchema.nullable().optional(),
});

/** Replacement for one scope's settings. */
export type UpdateBudget = z.infer<typeof UpdateBudgetSchema>;

/**
 * Groupings of the organization usage report.
 *
 * @remarks
 * `scope` (the default) returns the organization, project and member rows in
 * `rows`. `model` and `account` return {@link BudgetUsageBreakdownRow}s in
 * `breakdown` instead: usage by the model that answered, or by the agent
 * account that paid (a row per agent driver for usage without an account).
 */
export const BUDGET_USAGE_GROUPS = ['scope', 'model', 'account'] as const;

/** Schema of a grouping of the organization usage report, see {@link BUDGET_USAGE_GROUPS}. */
export const BudgetUsageGroupSchema = z.enum(BUDGET_USAGE_GROUPS);

/** A grouping of the organization usage report. */
export type BudgetUsageGroup = z.infer<typeof BudgetUsageGroupSchema>;

/** Value of the `accountId` filter that selects usage without an agent account. */
export const BUDGET_USAGE_NO_ACCOUNT = 'none';

/** Longest model name accepted as a filter, the length the gateway records. */
export const MAX_BUDGET_USAGE_MODEL_LENGTH = 200;

/**
 * Query for a reporting period. Dates and boundaries use UTC.
 *
 * @remarks
 * `groupBy` defaults to `scope`, the report this route always returned.
 * Filters are optional and combine with "and": `projectId`, `memberId` (the
 * session owner who paid), `model` (exact name) and `accountId` (an agent
 * account, or {@link BUDGET_USAGE_NO_ACCOUNT}). Without a filter, `scope`
 * rows come from the materialized rollups that budgets enforce; with a
 * filter, and for the `model` and `account` groupings, the report is computed
 * from the retained sources (completed turns and model gateway requests).
 */
export const BudgetUsageQuerySchema = z.strictObject({
  month: z.string().regex(/^[1-9]\d{3}-(?:0[1-9]|1[0-2])$/),
  period: z.enum(['day', 'month']).default('month'),
  groupBy: BudgetUsageGroupSchema.default('scope'),
  projectId: IdSchema.optional(),
  memberId: IdSchema.optional(),
  model: z.string().min(1).max(MAX_BUDGET_USAGE_MODEL_LENGTH).optional(),
  accountId: z.union([IdSchema, z.literal(BUDGET_USAGE_NO_ACCOUNT)]).optional(),
});

/** Query for one reporting month grouped by day or month, with an optional grouping and filters. */
export type BudgetUsageQuery = z.infer<typeof BudgetUsageQuerySchema>;

/** Query string accepted by `budgetUsagePath` and its export, before defaults. */
export type BudgetUsageQueryInput = z.input<typeof BudgetUsageQuerySchema>;

const CountSchema = z.string().regex(/^\d+$/);

const UsageRowSchema = z.object({
  date: z.string(),
  scope: BudgetScopeSchema,
  id: IdSchema,
  label: z.string().nullable(),
  inputTokens: CountSchema,
  outputTokens: CountSchema,
  turns: CountSchema,
  requests: CountSchema,
  estimatedUsd: z.string().nullable(),
});

const BudgetTargetSchema = z.object({
  scope: BudgetScopeSchema,
  id: IdSchema,
  label: z.string(),
  limits: BudgetLimitsSchema,
  activeSessions: z.int().nonnegative(),
  activeSandboxes: z.int().nonnegative(),
});

/**
 * One row of the `model` or `account` grouping.
 *
 * @remarks
 * A `model` row names the model the gateway recorded, or the session's model
 * for turns the driver reported itself; `model` is null when neither is
 * known. An `account` row names the agent account by its label and provider,
 * never its credential or the identity its CLI signed in with; usage without
 * an account (the server's environment) is one row per driver, with
 * `accountId` null.
 */
export const BudgetUsageBreakdownRowSchema = z.object({
  date: z.string(),
  group: z.enum(['model', 'account']),
  /** Model name, for a `model` row; null when unknown or for an `account` row. */
  model: z.string().nullable(),
  /** Agent account, for an `account` row with one; else null. */
  accountId: IdSchema.nullable(),
  /** Account label, or null (no account, or an account since removed). */
  label: z.string().nullable(),
  /** The account's agent, or the sessions' driver; null when unknown. */
  driver: AgentDriverIdSchema.nullable(),
  /** Gateway provider of an API key account; null otherwise. */
  provider: AgentKeyProviderSchema.nullable(),
  inputTokens: CountSchema,
  outputTokens: CountSchema,
  turns: CountSchema,
  requests: CountSchema,
  estimatedUsd: z.string().nullable(),
});

/** One row of the `model` or `account` grouping. */
export type BudgetUsageBreakdownRow = z.infer<typeof BudgetUsageBreakdownRowSchema>;

/**
 * Latest provider plan limits recorded for an agent account the viewer may
 * see: the organization's own accounts and the viewer's personal ones.
 * Other members' personal accounts carry no plan entry.
 */
export const BudgetAccountPlanSchema = z.object({
  accountId: IdSchema,
  /** The plan as the driver names it ("Claude Max"), or null. */
  planLabel: z.string().nullable(),
  /** The last snapshot's meters (5-hour and weekly windows, percent, reset time). */
  meters: z.array(UsageMeterSchema),
  /** When the snapshot was reported. */
  reportedAt: TimestampSchema,
});

/** Latest plan limits of a visible agent account. */
export type BudgetAccountPlan = z.infer<typeof BudgetAccountPlanSchema>;

/** An agent account that has usage in the month, for the account filter. */
export const BudgetUsageAccountOptionSchema = z.object({
  id: IdSchema,
  label: z.string(),
  driver: AgentDriverIdSchema,
  provider: AgentKeyProviderSchema.nullable(),
});

/** An agent account offered by the account filter. */
export type BudgetUsageAccountOption = z.infer<typeof BudgetUsageAccountOptionSchema>;

/** Filter choices: the models and agent accounts with usage in the month, whatever the filters. */
export const BudgetUsageFacetsSchema = z.object({
  models: z.array(z.string()),
  accounts: z.array(BudgetUsageAccountOptionSchema),
});

/** Filter choices for the reporting month. */
export type BudgetUsageFacets = z.infer<typeof BudgetUsageFacetsSchema>;

/**
 * The organization report and the currently editable limits. Counters are exact decimal strings.
 *
 * @remarks
 * `rows` holds the `scope` grouping and is empty for the others; `breakdown`
 * holds the `model` and `account` groupings and is empty for `scope`. `plans`
 * is filled for the `account` grouping only. The new fields default for
 * responses from servers that predate them.
 */
export const BudgetUsageSchema = z.object({
  rates: BudgetRatesSchema.nullable(),
  groupBy: BudgetUsageGroupSchema.default('scope'),
  rows: z.array(UsageRowSchema),
  breakdown: z.array(BudgetUsageBreakdownRowSchema).default([]),
  plans: z.array(BudgetAccountPlanSchema).default([]),
  facets: BudgetUsageFacetsSchema.default({ models: [], accounts: [] }),
  targets: z.array(BudgetTargetSchema),
});

/** A report for the requested period with the organization's current settings. */
export type BudgetUsage = z.infer<typeof BudgetUsageSchema>;

/** The runner asks to start a queued prompt after sending events through this sequence. */
export const TurnAdmissionRequestSchema = z.strictObject({
  commandId: IdSchema,
  throughSeq: z.int().nonnegative(),
});

/**
 * Builds the runner-authenticated turn admission route.
 * @param sessionId - Session that owns the prompt.
 * @returns API path.
 */
export function turnAdmissionPath(sessionId: string): string {
  return `/api/runner/sessions/${encodeURIComponent(sessionId)}/turn-admission`;
}

/**
 * Builds the organization budget API base path.
 * @param organizationId - Organization to report or configure.
 * @returns Organization usage endpoint. Append `/export` for CSV and
 *   {@link budgetUsageSearch} for the query.
 */
export function budgetUsagePath(organizationId: string): string {
  return `/api/organizations/${encodeURIComponent(organizationId)}/usage`;
}

/**
 * Builds the query string of the organization usage report and its export,
 * leaving out unset filters and the default grouping so older servers accept it.
 * @param query - Month, period, grouping and filters.
 * @returns URL search parameters, without the leading `?`.
 */
export function budgetUsageSearch(query: BudgetUsageQueryInput): string {
  const params = new URLSearchParams({ month: query.month });
  if (query.period !== undefined) params.set('period', query.period);
  if (query.groupBy !== undefined && query.groupBy !== 'scope')
    params.set('groupBy', query.groupBy);
  for (const key of ['projectId', 'memberId', 'model', 'accountId'] as const) {
    const value = query[key];
    if (value !== undefined) params.set(key, value);
  }
  return params.toString();
}
