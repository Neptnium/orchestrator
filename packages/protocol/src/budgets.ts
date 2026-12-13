import { z } from 'zod';
import { IdSchema } from './common.js';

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

/** Query for a reporting period. Dates and boundaries use UTC. */
export const BudgetUsageQuerySchema = z.strictObject({
  month: z.string().regex(/^[1-9]\d{3}-(?:0[1-9]|1[0-2])$/),
  period: z.enum(['day', 'month']).default('month'),
});

/** Query for one reporting month grouped by day or month. */
export type BudgetUsageQuery = z.infer<typeof BudgetUsageQuerySchema>;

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

/** The organization report and the currently editable limits. Counters are exact decimal strings. */
export const BudgetUsageSchema = z.object({
  rates: BudgetRatesSchema.nullable(),
  rows: z.array(UsageRowSchema),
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
 * @returns Organization usage endpoint.
 */
export function budgetUsagePath(organizationId: string): string {
  return `/api/organizations/${encodeURIComponent(organizationId)}/usage`;
}
