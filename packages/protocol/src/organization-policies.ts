import { z } from 'zod';
import { AgentExecutionModeSchema } from './agent-host.js';
import { ApprovalModeSchema, ModelIdSchema } from './agent.js';
import { AgentDriverIdSchema, IdSchema } from './common.js';
import { EgressRuleTextSchema } from './egress.js';
import { ProjectMcpServersSchema } from './project-mcp.js';
import { SandboxConcurrencySchema } from './sandbox-concurrency.js';
import { SandboxRegistrySchema } from './sandbox-image.js';

/** Sandbox resource caps. Absent fields inherit their enclosing limits. */
export const SandboxResourceLimitsSchema = z.strictObject({
  cpus: z.number().min(0.001).max(1000).optional(),
  memoryBytes: z.number().int().positive().optional(),
  diskBytes: z.number().int().positive().optional(),
  pidsLimit: z.number().int().positive().max(2_147_483_647).optional(),
});

/** Limits that may be lowered by an organization or project. */
export type SandboxResourceLimits = z.infer<typeof SandboxResourceLimitsSchema>;

/** A full policy replacement. Omitted fields add no restriction. Empty allowlists deny all entries. */
export const OrganizationPolicySchema = z.strictObject({
  allowedAgentExecutionModes: z.array(AgentExecutionModeSchema).max(2).optional(),
  allowedAgents: z.array(AgentDriverIdSchema).max(20).optional(),
  allowedModels: z.partialRecord(AgentDriverIdSchema, z.array(ModelIdSchema).max(100)).optional(),
  maxApprovalMode: ApprovalModeSchema.optional(),
  requireRestrictedEgress: z.boolean().optional(),
  requireHardenedSandbox: z.boolean().optional(),
  allowedExtraHosts: z.array(EgressRuleTextSchema).max(100).optional(),
  sandboxResources: SandboxResourceLimitsSchema.optional(),
  sandboxConcurrency: SandboxConcurrencySchema.optional(),
  allowedImageRegistries: z.array(SandboxRegistrySchema).max(100).optional(),
  allowDockerfileBuilds: z.boolean().optional(),
  requirePullRequestReview: z.boolean().optional(),
  allowedMcpServers: ProjectMcpServersSchema.optional(),
  allowAnonymousArtifactLinks: z.boolean().optional(),
});

/** Policy stored at instance or organization scope. */
export type OrganizationPolicy = z.infer<typeof OrganizationPolicySchema>;

/** A project setting that prevents new sessions under the current policy. */
export const PolicyViolationSchema = z.object({
  scope: z.enum(['instance', 'organization']),
  policy: z.string(),
  field: z.string(),
  message: z.string(),
});

/** A machine-readable policy refusal with text suitable for settings screens. */
export type PolicyViolation = z.infer<typeof PolicyViolationSchema>;

/** Policy settings and the projects whose current settings violate them. */
export const PolicySettingsSchema = z.object({
  policy: OrganizationPolicySchema,
  instanceDefaults: OrganizationPolicySchema,
  affectedProjects: z.array(
    z.object({
      id: IdSchema,
      name: z.string(),
      violations: z.array(PolicyViolationSchema),
    }),
  ),
});

/** Response from the instance defaults and organization policy settings endpoints. */
export type PolicySettings = z.infer<typeof PolicySettingsSchema>;

/** The policy constraints that apply to a project, ordered from instance to organization. */
export const PolicyLayersSchema = z.array(
  z.object({ scope: PolicyViolationSchema.shape.scope, policy: OrganizationPolicySchema }),
);

/** Policy constraints with the scope responsible for each refusal. */
export type PolicyLayers = z.infer<typeof PolicyLayersSchema>;

/**
 * Checks the agent and model allowlists used by the server and model picker.
 *
 * @param layers - Policies applying to the project.
 * @param driver - Selected driver.
 * @param model - Explicit model or null for a provider-selected default.
 * @returns The first violated constraint, if any.
 */
export function agentAllowlistViolation(
  layers: PolicyLayers,
  driver: z.infer<typeof AgentDriverIdSchema>,
  model: string | null,
): PolicyViolation | undefined {
  for (const { scope, policy } of layers) {
    if (policy.allowedAgents !== undefined && !policy.allowedAgents.includes(driver)) {
      return {
        scope,
        policy: 'allowedAgents',
        field: 'driver',
        message: `Agent ${driver} is outside the ${scope} policy allowlist.`,
      };
    }
    if (
      policy.allowedModels !== undefined &&
      (model === null || policy.allowedModels[driver]?.includes(model) !== true)
    ) {
      return {
        scope,
        policy: 'allowedModels',
        field: 'model',
        message:
          model === null
            ? `The ${scope} policy requires an explicit allowed model for ${driver}.`
            : `Model ${model} for ${driver} is outside the ${scope} policy allowlist.`,
      };
    }
  }
  return undefined;
}
