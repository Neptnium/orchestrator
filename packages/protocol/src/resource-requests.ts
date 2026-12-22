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

/**
 * The tiers in force when a request was decided: up to `autoApproveMax` it is
 * granted with no human, up to `approvalMax` with approval, above it refused.
 */
export const ResourceRequestTiersSchema = z.object({
  autoApproveMax: SandboxComputeLimitsSchema,
  approvalMax: SandboxComputeLimitsSchema,
});

/** Tiers recorded with a request, see {@link ResourceRequestTiersSchema}. */
export type ResourceRequestTiers = z.infer<typeof ResourceRequestTiersSchema>;

/** A persisted resize request as shown in the timeline and returned to the runner. */
export const ResourceRequestSchema = z.object({
  id: IdSchema,
  limits: SandboxComputeLimitsSchema,
  /** Null for requests recorded before the tiers were stored; absent from older servers. */
  tiers: ResourceRequestTiersSchema.nullable().default(null),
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

/** Bytes in one GiB, the unit of memory in tier settings and messages. */
export const GIB = 1024 ** 3;

function trimmed(value: number): string {
  return String(Math.round(value * 100) / 100);
}

/**
 * Formats a memory amount the same way in server messages and the interface.
 * @param bytes - Memory in bytes.
 * @returns Text such as `8 GiB`, or MiB below 1 GiB.
 */
export function formatSandboxMemory(bytes: number): string {
  return bytes < GIB ? `${trimmed(bytes / 1024 ** 2)} MiB` : `${trimmed(bytes / GIB)} GiB`;
}

/**
 * Formats a memory amount in GiB exactly: the shortest text that a GiB field
 * rounding to whole bytes saves as this very byte count. Ten decimals always
 * suffice (a byte is about 9.3e-10 GiB). {@link formatSandboxMemory} rounds
 * to two decimals and switches to MiB, so a limit of 1.236 GiB would read
 * "1.24 GiB" and 1 MiB could not be typed in a GiB field; use this where a
 * person compares or types the amount.
 * @param bytes - The amount, in bytes.
 * @returns Text such as `1.236 GiB` or `0.0009765625 GiB`.
 */
export function formatSandboxMemoryGiB(bytes: number): string {
  const exact = bytes / GIB;
  for (let digits = 0; digits < 10; digits++) {
    const text = Number(exact.toFixed(digits));
    if (Math.round(text * GIB) === bytes) return `${String(text)} GiB`;
  }
  return `${String(Number(exact.toFixed(10)))} GiB`;
}

/**
 * Formats CPU and memory the same way in server messages and the interface.
 * @param limits - Cores and bytes.
 * @returns Text such as `4 vCPU · 8 GiB`.
 */
export function formatSandboxCompute(limits: SandboxComputeLimits): string {
  return `${trimmed(limits.cpus)} vCPU · ${formatSandboxMemory(limits.memoryBytes)}`;
}
