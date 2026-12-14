import { z } from 'zod';
import { IdSchema } from './common.js';

/** CPU and memory limits requested or granted for one sandbox. */
export const SandboxComputeLimitsSchema = z.strictObject({
  cpus: z.number().positive(),
  memoryBytes: z.number().int().positive(),
});

/** CPU and memory limits, in cores and bytes respectively. */
export type SandboxComputeLimits = z.infer<typeof SandboxComputeLimitsSchema>;

/** Agent request with an idempotency key and optional explanation. */
export const ResourceRequestInputSchema = SandboxComputeLimitsSchema.extend({
  cpus: z.number().min(0.001).max(1000),
  id: IdSchema,
  reason: z.string().trim().min(1).max(500).optional(),
}).refine(({ cpus }) => Math.abs(cpus * 1000 - Math.round(cpus * 1000)) < 1e-8, {
  path: ['cpus'],
  error: 'CPU must be specified in whole millicores',
});

/** Input to the runner's resize request endpoint. */
export type ResourceRequestInput = z.infer<typeof ResourceRequestInputSchema>;

/** The answer an owner can send for a pending request. */
export const ResourceDecisionSchema = z.strictObject({ decision: z.enum(['approve', 'deny']) });

/** The owner's decision. */
export type ResourceDecision = z.infer<typeof ResourceDecisionSchema>;

/** State of a resize request, including the provider's final outcome. */
export const ResourceRequestStateSchema = z.enum([
  'pending',
  'applying',
  'approved',
  'denied',
  'expired',
  'failed',
]);

/** Stored state of a resize request. */
export type ResourceRequestState = z.infer<typeof ResourceRequestStateSchema>;

/** A persisted resize request as shown in the timeline and returned to the runner. */
export const ResourceRequestSchema = z.object({
  id: IdSchema,
  limits: SandboxComputeLimitsSchema,
  reason: z.string().nullable(),
  state: ResourceRequestStateSchema,
  message: z.string().nullable(),
  afterSeq: z.number().int().nonnegative(),
  createdAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
});

/** A resize request and its current status. */
export type ResourceRequest = z.infer<typeof ResourceRequestSchema>;

/** Response to a runner status read or request submission. */
export const RunnerResourceStatusSchema = z.object({
  limits: SandboxComputeLimitsSchema.nullable(),
  request: ResourceRequestSchema.nullable(),
});

/** Granted limits and, when selected, the status of a specific request. */
export type RunnerResourceStatus = z.infer<typeof RunnerResourceStatusSchema>;

/** Time allowed for an owner decision, in seconds. */
export const RESOURCE_REQUEST_EXPIRY_SECONDS = 300;

/** Runner-token route for sandbox limits and resize requests. */
export const RUNNER_RESOURCES_ROUTE = '/api/runner/sessions/:sessionId/resources';

/**
 * Builds the runner route for the session's resources.
 * @param sessionId - Session attached to the runner's sandbox.
 * @returns The path relative to the runner server's base URL.
 */
export function runnerResourcesPath(sessionId: string): string {
  return RUNNER_RESOURCES_ROUTE.replace(':sessionId', encodeURIComponent(sessionId));
}
