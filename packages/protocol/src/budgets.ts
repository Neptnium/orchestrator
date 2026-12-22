import { z } from 'zod';
import { AgentKeyProviderSchema } from './agent-support.js';
import { AgentDriverIdSchema, IdSchema, TimestampSchema } from './common.js';
import { UsageMeterSchema } from './usage.js';

/** Shared organization settings page for consumption and limits. */
export const BUDGETS_SETTINGS_PAGE_PATH = '/settings/organization/usage';

/**
 * Scopes for an organization's accounting and limits.
 *
 * @remarks
 * `agent_account` caps one agent account (a member's connected account or an
 * organization key) across every session that bills it; it carries token and
 * USD limits only, never concurrency quotas.
 */
export const BudgetScopeSchema = z.enum(['organization', 'project', 'member', 'agent_account']);

/** Scope for an organization's accounting and limits. */
export type BudgetScope = z.infer<typeof BudgetScopeSchema>;

/** Settings for a scope. Null removes the corresponding limit. */
export const BudgetLimitsSchema = z.strictObject({
  monthlyTokens: z.int().positive().nullable(),
  monthlyUsd: z.number().positive().max(1e9).nullable(),
  /** Tokens per UTC day; absent from settings saved before daily limits existed. */
  dailyTokens: z.int().positive().nullable().default(null),
  /** Estimated USD per UTC day; absent from settings saved before daily limits existed. */
  dailyUsd: z.number().positive().max(1e9).nullable().default(null),
  softPercent: z.int().min(1).max(99),
});

/**
 * A concurrency quota a client of the previous version still sends: the
 * limits of sessions and sandboxes running at once moved to Settings ›
 * Sandboxes › Running at once (migration `running-at-once`). Accepted empty
 * for one release, refused with a value.
 */
const RetiredConcurrencySchema = z
  .null({ error: 'Concurrency limits moved to Settings › Sandboxes › Running at once' })
  .optional();

/** Settings for a scope. */
export type BudgetLimits = z.infer<typeof BudgetLimitsSchema>;

/** Settings for a scope as a client sends them (the daily limits may be left out). */
export type BudgetLimitsInput = z.input<typeof BudgetLimitsSchema>;

/** Time zone of usage reports for organizations that never chose one. */
export const DEFAULT_USAGE_TIME_ZONE = 'UTC';

/**
 * Tells whether a string names a time zone the runtime knows (IANA name or `UTC`).
 * @param value - Candidate time zone.
 * @returns True when `Intl` accepts it.
 */
export function isUsageTimeZone(value: string): boolean {
  if (value.length === 0 || value.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

/** Schema of an organization's usage report time zone. */
export const UsageTimeZoneSchema = z.string().refine(isUsageTimeZone, 'Unknown time zone');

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

/**
 * Replacement for one scope's settings. Rates and the report time zone are
 * accepted on the organization scope only; leaving them out keeps the stored
 * values.
 */
export const UpdateBudgetSchema = BudgetLimitsSchema.extend({
  rates: BudgetRatesSchema.nullable().optional(),
  timeZone: UsageTimeZoneSchema.optional(),
  concurrentSessions: RetiredConcurrencySchema,
  concurrentSandboxes: RetiredConcurrencySchema,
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

/** Full days before today whose average drives the month-end forecast. */
export const USAGE_FORECAST_TRAILING_DAYS = 7;

/** A day is a spike above this many times the trailing daily average. */
export const USAGE_SPIKE_FACTOR = 3;

/** Fewest tokens in a day for it to count as a spike, so tiny scopes stay quiet. */
export const USAGE_SPIKE_MIN_TOKENS = 50_000;

/**
 * Usage counted against a scope's limits in the current enforcement windows
 * (the UTC day and the UTC month), as exact decimal strings. USD is null
 * without organization rates.
 */
export const BudgetWindowUsageSchema = z.object({
  dayTokens: CountSchema,
  dayUsd: z.string().nullable(),
  monthTokens: CountSchema,
  monthUsd: z.string().nullable(),
  /** When the current UTC day ends, the reset of daily limits. */
  dayResetsAt: TimestampSchema,
  /** When the current UTC month ends, the reset of monthly limits. */
  monthResetsAt: TimestampSchema,
  /**
   * Month-end tokens at the current pace: month to date plus the average of
   * the last {@link USAGE_FORECAST_TRAILING_DAYS} full days for each day left.
   */
  forecastTokens: CountSchema.default('0'),
  /** The same in estimated USD, or null without rates. */
  forecastUsd: z.string().nullable().default(null),
  /** Average tokens a day over the last {@link USAGE_FORECAST_TRAILING_DAYS} full days. */
  dailyAverageTokens: CountSchema.default('0'),
  /** Whether today is a spike: above {@link USAGE_SPIKE_FACTOR} times that average. */
  spike: z.boolean().default(false),
});

/** Usage counted against a scope's limits in the current windows. */
export type BudgetWindowUsage = z.infer<typeof BudgetWindowUsageSchema>;

/** A scope whose limits the organization can edit, with its live counters. */
export const BudgetTargetSchema = z.object({
  scope: BudgetScopeSchema,
  id: IdSchema,
  label: z.string(),
  limits: BudgetLimitsSchema,
  activeSessions: z.int().nonnegative(),
  activeSandboxes: z.int().nonnegative(),
  /** Usage in the current enforcement windows; null from servers that predate it. */
  windows: BudgetWindowUsageSchema.nullable().default(null),
});

/** A scope whose limits the organization can edit. */
export type BudgetTarget = z.infer<typeof BudgetTargetSchema>;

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
  /** Time zone of the organization's usage reports. */
  timeZone: z.string().default(DEFAULT_USAGE_TIME_ZONE),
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

/** Longest reporting range of the usage insights, in days. */
export const MAX_USAGE_INSIGHTS_DAYS = 366;

/** Most series a usage chart stacks before folding the rest into "Other". */
export const MAX_USAGE_SERIES = 8;

/** Most sessions listed in the top sessions table. */
export const MAX_USAGE_TOP_SESSIONS = 25;

/** Dimensions a usage chart can stack by. */
export const USAGE_STACKS = ['provider', 'model', 'member', 'project'] as const;

/** Schema of a usage chart's stacking dimension, see {@link USAGE_STACKS}. */
export const UsageStackSchema = z.enum(USAGE_STACKS);

/** A usage chart's stacking dimension. */
export type UsageStack = z.infer<typeof UsageStackSchema>;

const CalendarDateSchema = z.iso.date();

/** Ranges the usage insights resolve in the organization's time zone. */
export const USAGE_PRESETS = ['today', '7d', '30d', 'month'] as const;

/** Schema of a usage range preset, see {@link USAGE_PRESETS}. */
export const UsagePresetSchema = z.enum(USAGE_PRESETS);

/** A usage range preset: today, the last 7 or 30 days (today included), or this month. */
export type UsagePreset = z.infer<typeof UsagePresetSchema>;

/**
 * Query of the organization usage insights.
 *
 * @remarks
 * Either a `preset`, resolved by the server in the organization's report
 * time zone, or `from` and `to`: calendar dates, both included, in that
 * time zone. One day is reported by hour, longer ranges by day. Filters
 * combine with "and": `projectId`, `memberId` (the session owner),
 * `accountId` (an agent account, or {@link BUDGET_USAGE_NO_ACCOUNT}),
 * `provider` (the agent driver) and `model` (exact name).
 */
export const UsageInsightsQuerySchema = z
  .strictObject({
    preset: UsagePresetSchema.optional(),
    from: CalendarDateSchema.optional(),
    to: CalendarDateSchema.optional(),
    stackBy: UsageStackSchema.default('provider'),
    projectId: IdSchema.optional(),
    memberId: IdSchema.optional(),
    accountId: z.union([IdSchema, z.literal(BUDGET_USAGE_NO_ACCOUNT)]).optional(),
    provider: AgentDriverIdSchema.optional(),
    model: z.string().min(1).max(MAX_BUDGET_USAGE_MODEL_LENGTH).optional(),
  })
  .refine(
    ({ preset, from, to }) => preset !== undefined || (from !== undefined && to !== undefined),
    { error: 'Give a preset, or from and to', path: ['from'] },
  )
  .refine(({ from, to }) => from === undefined || to === undefined || from <= to, {
    error: 'from must not be after to',
    path: ['to'],
  })
  .refine(
    ({ from, to }) =>
      from === undefined ||
      to === undefined ||
      (Date.parse(to) - Date.parse(from)) / 86_400_000 < MAX_USAGE_INSIGHTS_DAYS,
    { error: `The range is limited to ${String(MAX_USAGE_INSIGHTS_DAYS)} days`, path: ['to'] },
  );

/** Query of the organization usage insights. */
export type UsageInsightsQuery = z.infer<typeof UsageInsightsQuerySchema>;

/** Query string accepted by {@link usageInsightsSearch}, before defaults. */
export type UsageInsightsQueryInput = z.input<typeof UsageInsightsQuerySchema>;

/**
 * Counters of a usage aggregate, as exact decimal strings.
 *
 * @remarks
 * `inputTokens` is the input that budgets count, so it includes the cache
 * reads and writes the gateway measured on Anthropic requests;
 * `cacheReadTokens` and `cacheWriteTokens` are that cached share (zero for
 * usage a driver reported, which has no cache split). `estimatedUsd` applies
 * the organization's blended rates, or is null without rates.
 */
export const usageCountersShape = {
  inputTokens: CountSchema,
  outputTokens: CountSchema,
  cacheReadTokens: CountSchema,
  cacheWriteTokens: CountSchema,
  turns: CountSchema,
  requests: CountSchema,
  estimatedUsd: z.string().nullable(),
};

/** Schema of the counters of a usage aggregate, see {@link usageCountersShape}. */
export const UsageCountersSchema = z.object(usageCountersShape);

/** Counters of a usage aggregate. */
export type UsageCounters = z.infer<typeof UsageCountersSchema>;

/** Totals of the period: the counters plus distinct sessions and members. */
export const UsageTotalsSchema = z.object({
  ...usageCountersShape,
  sessions: CountSchema,
  activeMembers: CountSchema,
});

/** Totals of a period. */
export type UsageTotals = z.infer<typeof UsageTotalsSchema>;

/**
 * One point of the usage chart: a bucket and a stack key.
 *
 * @remarks
 * `bucket` is the local start of the hour (`2026-12-19T14:00`) or the local
 * date (`2026-12-19`) in the report's time zone. `key` names the stack (a
 * driver, model, member or project ID; `other` for the folded rest; `none`
 * when unknown).
 */
export const UsageSeriesPointSchema = z.object({
  bucket: z.string(),
  key: z.string(),
  tokens: CountSchema,
  turns: CountSchema,
  estimatedUsd: z.string().nullable(),
});

/** One point of the usage chart. */
export type UsageSeriesPoint = z.infer<typeof UsageSeriesPointSchema>;

/** A stack of the usage chart, in legend order (largest first, `other` last). */
export const UsageSeriesStackSchema = z.object({ key: z.string(), label: z.string() });

/** A stack of the usage chart. */
export type UsageSeriesStack = z.infer<typeof UsageSeriesStackSchema>;

/** Usage of one member (session owner) in the period. */
export const UsageMemberRowSchema = z.object({
  id: IdSchema,
  /** Email, or null for a former member. */
  label: z.string().nullable(),
  /** Display name, or null. */
  name: z.string().nullable(),
  ...usageCountersShape,
  sessions: CountSchema,
  lastActiveAt: TimestampSchema,
});

/** Usage of one member in the period. */
export type UsageMemberRow = z.infer<typeof UsageMemberRowSchema>;

/**
 * Usage of one agent account in the period, or of the server's environment
 * for one driver (`accountId` null).
 */
export const UsageAccountRowSchema = z.object({
  accountId: IdSchema.nullable(),
  /** Account label, or null (no account, or an account since removed). */
  label: z.string().nullable(),
  driver: AgentDriverIdSchema.nullable(),
  provider: AgentKeyProviderSchema.nullable(),
  /** `organization` for a shared organization key, `personal` for a member's account. */
  owner: z.enum(['organization', 'personal']).nullable(),
  ...usageCountersShape,
  /** Distinct members who used it in the period. */
  members: CountSchema,
  /** Latest plan meters, for accounts the viewer may see; else null. */
  plan: BudgetAccountPlanSchema.nullable(),
});

/** Usage of one agent account in the period. */
export type UsageAccountRow = z.infer<typeof UsageAccountRowSchema>;

/** Usage of one project in the period. */
export const UsageProjectRowSchema = z.object({
  id: IdSchema,
  /** Project name, or null for a deleted project. */
  label: z.string().nullable(),
  ...usageCountersShape,
  sessions: CountSchema,
  members: CountSchema,
});

/** Usage of one project in the period. */
export type UsageProjectRow = z.infer<typeof UsageProjectRowSchema>;

/** Usage of one model in the period; `model` is null when unknown. */
export const UsageModelRowSchema = z.object({
  model: z.string().nullable(),
  /** The driver that ran it most, or null. */
  driver: AgentDriverIdSchema.nullable(),
  ...usageCountersShape,
  sessions: CountSchema,
});

/** Usage of one model in the period. */
export type UsageModelRow = z.infer<typeof UsageModelRowSchema>;

/**
 * One of the period's top sessions by tokens.
 *
 * @remarks
 * Its usage always counts, but its title and link are only for viewers who
 * may read the session (`visible`): a member's private chat billing an
 * organization key shows as a private chat to admins.
 */
export const UsageSessionRowSchema = z.object({
  id: IdSchema,
  /** Session title, or null (deleted, or not visible to the viewer). */
  title: z.string().nullable(),
  /** Whether the viewer may open the session. */
  visible: z.boolean(),
  projectId: IdSchema.nullable(),
  projectLabel: z.string().nullable(),
  memberId: IdSchema,
  memberLabel: z.string().nullable(),
  driver: AgentDriverIdSchema.nullable(),
  ...usageCountersShape,
  lastActiveAt: TimestampSchema,
});

/** One of the period's top sessions. */
export type UsageSessionRow = z.infer<typeof UsageSessionRowSchema>;

/** A labelled choice of a filter menu. */
export const UsageFacetOptionSchema = z.object({ id: z.string(), label: z.string() });

/** A labelled choice of a filter menu. */
export type UsageFacetOption = z.infer<typeof UsageFacetOptionSchema>;

/** Filter choices: everything with usage in the period, whatever the filters. */
export const UsageInsightsFacetsSchema = z.object({
  projects: z.array(UsageFacetOptionSchema),
  members: z.array(UsageFacetOptionSchema),
  accounts: z.array(BudgetUsageAccountOptionSchema),
  providers: z.array(AgentDriverIdSchema),
  models: z.array(z.string()),
});

/** Filter choices of the usage insights. */
export type UsageInsightsFacets = z.infer<typeof UsageInsightsFacetsSchema>;

/**
 * Month-end forecast of the filtered usage in the report's time zone, for
 * the tiles.
 *
 * @remarks
 * Independent of the selected period: the current month of the report's
 * time zone. `forecastTokens` is `monthTokens` plus `dailyAverageTokens`
 * (the last {@link USAGE_FORECAST_TRAILING_DAYS} full days) times
 * `daysLeft` (full days after today).
 */
export const UsageForecastSchema = z.object({
  /** The month, `YYYY-MM`. */
  month: z.string(),
  monthTokens: CountSchema,
  forecastTokens: CountSchema,
  forecastUsd: z.string().nullable(),
  dailyAverageTokens: CountSchema,
  daysLeft: z.int().nonnegative(),
});

/** Month-end forecast of the filtered usage. */
export type UsageForecast = z.infer<typeof UsageForecastSchema>;

/**
 * The organization usage insights: totals, chart, breakdowns and limits.
 *
 * @remarks
 * Every aggregate honours the filters; `previous` is the same aggregate over
 * the equally long period just before, for the tiles' trend. `targets` lists
 * the editable limits (organization, projects, members and agent accounts)
 * with their usage in the enforcement windows, which are UTC days and months
 * whatever the report's time zone.
 */
export const UsageInsightsSchema = z.object({
  timeZone: z.string(),
  /** The preset the range came from, or null for a custom range. */
  preset: UsagePresetSchema.nullable(),
  from: CalendarDateSchema,
  to: CalendarDateSchema,
  granularity: z.enum(['hour', 'day']),
  stackBy: UsageStackSchema,
  rates: BudgetRatesSchema.nullable(),
  totals: UsageTotalsSchema,
  previous: UsageTotalsSchema,
  buckets: z.array(z.string()),
  stacks: z.array(UsageSeriesStackSchema),
  series: z.array(UsageSeriesPointSchema),
  members: z.array(UsageMemberRowSchema),
  accounts: z.array(UsageAccountRowSchema),
  projects: z.array(UsageProjectRowSchema),
  models: z.array(UsageModelRowSchema),
  sessions: z.array(UsageSessionRowSchema),
  facets: UsageInsightsFacetsSchema,
  /** Month-end forecast of the filtered usage, in the report's time zone. */
  forecast: UsageForecastSchema,
  targets: z.array(BudgetTargetSchema),
});

/** The organization usage insights. */
export type UsageInsights = z.infer<typeof UsageInsightsSchema>;

/**
 * Builds the organization usage insights path.
 * @param organizationId - Organization to report.
 * @returns API path; append {@link usageInsightsSearch} for the query.
 */
export function usageInsightsPath(organizationId: string): string {
  return `${budgetUsagePath(organizationId)}/insights`;
}

/**
 * Builds the query string of the usage insights, leaving out unset fields.
 * @param query - Range, stacking and filters.
 * @returns URL search parameters, without the leading `?`.
 */
export function usageInsightsSearch(query: UsageInsightsQueryInput): string {
  const params = new URLSearchParams();
  if (query.stackBy !== undefined) params.set('stackBy', query.stackBy);
  for (const key of [
    'preset',
    'from',
    'to',
    'projectId',
    'memberId',
    'accountId',
    'provider',
    'model',
  ] as const) {
    const value = query[key];
    if (value !== undefined) params.set(key, value);
  }
  return params.toString();
}

/**
 * A limit that applies to the caller's next turn in a session and is at or
 * past its warning threshold.
 *
 * @remarks
 * `exceeded` means the next prompt is refused until `resetsAt`. `label` names
 * the scope for display (the project's name, the account's label, "you" for
 * the caller's own member limit, or the organization's name).
 */
export const UsageLimitStateSchema = z.object({
  scope: BudgetScopeSchema,
  label: z.string(),
  window: z.enum(['day', 'month']),
  unit: z.enum(['tokens', 'usd']),
  used: z.string(),
  limit: z.string(),
  percent: z.number().nonnegative(),
  exceeded: z.boolean(),
  resetsAt: TimestampSchema,
});

/** A limit at or past its warning threshold for the caller's next turn. */
export type UsageLimitState = z.infer<typeof UsageLimitStateSchema>;

/** Limits at or past their warning threshold for a session's next turn, most severe first. */
export const UsageLimitStatusSchema = z.object({ limits: z.array(UsageLimitStateSchema) });

/** Limits at or past their warning threshold for a session's next turn. */
export type UsageLimitStatus = z.infer<typeof UsageLimitStatusSchema>;

/**
 * Builds the route the composer reads to warn about usage limits.
 * @param sessionId - Session whose next turn the limits apply to.
 * @returns API path.
 */
export function usageLimitStatusPath(sessionId: string): string {
  return `/api/sessions/${encodeURIComponent(sessionId)}/usage-limits`;
}
