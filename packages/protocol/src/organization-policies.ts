import { z } from 'zod';
import { ApprovalModeSchema, ModelIdSchema } from './agent.js';
import { AgentDriverIdSchema, IdSchema } from './common.js';
import { EgressRuleTextSchema } from './egress.js';
import { SandboxComputeLimitsSchema } from './resource-requests.js';
import { ProjectMcpServersSchema } from './project-mcp.js';
import { SandboxConcurrencySchema } from './sandbox-concurrency.js';
import { SandboxRegistrySchema } from './sandbox-image.js';

/** CPU and memory values of one sandbox resource tier. Absent fields inherit the enclosing value. */
export const SandboxComputeTierSchema = z.strictObject({
  cpus: z.number().min(0.001).max(1000).optional(),
  memoryBytes: z.number().int().positive().optional(),
});

/** CPU and memory values of one tier, in cores and bytes. */
export type SandboxComputeTier = z.infer<typeof SandboxComputeTierSchema>;

/**
 * The three CPU and memory tiers, from the smallest to the largest: the
 * allocation of a fresh sandbox, the largest request granted with no human,
 * and the largest request granted even with approval.
 */
export const SANDBOX_RESOURCE_TIERS = ['default', 'autoApproveMax', 'approvalMax'] as const;

/** One of {@link SANDBOX_RESOURCE_TIERS}. */
export type SandboxResourceTier = (typeof SANDBOX_RESOURCE_TIERS)[number];

/** The resources a tier sets, in display order. */
export const SANDBOX_TIER_RESOURCES = ['cpus', 'memoryBytes'] as const;

/** Labels used in messages and settings screens. */
export const SANDBOX_RESOURCE_TIER_LABELS: Record<SandboxResourceTier, string> = {
  default: 'default',
  autoApproveMax: 'automatic approval maximum',
  approvalMax: 'approval maximum',
};

/**
 * Lowest approval maximum: the absolute floor of a live resize and of a
 * resized sandbox's wake (`sandboxResizeFloor` on the server). A lower
 * approval maximum would leave resized sandboxes unable to wake.
 */
export const SANDBOX_APPROVAL_MAX_MINIMUM = { cpus: 0.1, memoryBytes: 64 * 1024 ** 2 } as const;

/**
 * Refuses an approval maximum below {@link SANDBOX_APPROVAL_MAX_MINIMUM}.
 * Checked when a value is written: policies saved before the tiers may hold a
 * lower migrated cap, which stays readable and enforced.
 * @param limits - Limits being written.
 * @param previous - Stored limits; an unchanged value is accepted.
 * @returns The resource and message of each value below the minimum.
 */
export function sandboxApprovalMaxRefusals(
  limits: { approvalMax?: SandboxComputeTier } | undefined,
  previous?: { approvalMax?: SandboxComputeTier },
): { resource: (typeof SANDBOX_TIER_RESOURCES)[number]; message: string }[] {
  return SANDBOX_TIER_RESOURCES.flatMap((resource) => {
    const maximum = limits?.approvalMax?.[resource];
    if (maximum === undefined || maximum >= SANDBOX_APPROVAL_MAX_MINIMUM[resource]) return [];
    if (previous?.approvalMax?.[resource] === maximum) return [];
    return [
      {
        resource,
        message:
          resource === 'cpus'
            ? 'The approval maximum CPU must be at least 0.1 vCPU so resized sandboxes can wake.'
            : 'The approval maximum memory must be at least 64 MiB so resized sandboxes can wake.',
      },
    ];
  });
}

const SandboxResourceFieldsSchema = z.strictObject({
  default: SandboxComputeTierSchema.optional(),
  autoApproveMax: SandboxComputeTierSchema.optional(),
  approvalMax: SandboxComputeTierSchema.optional(),
  diskBytes: z.number().int().positive().optional(),
  pidsLimit: z.number().int().positive().max(2_147_483_647).optional(),
});

function checkTierOrder(
  limits: z.infer<typeof SandboxResourceFieldsSchema>,
  context: z.RefinementCtx,
): void {
  for (const resource of SANDBOX_TIER_RESOURCES) {
    let lower: { tier: SandboxResourceTier; value: number } | undefined;
    for (const tier of SANDBOX_RESOURCE_TIERS) {
      const value = limits[tier]?.[resource];
      if (value === undefined) continue;
      if (lower !== undefined && value < lower.value) {
        context.addIssue({
          code: 'custom',
          path: [tier, resource],
          message: `The ${SANDBOX_RESOURCE_TIER_LABELS[tier]} ${resource === 'cpus' ? 'CPU' : 'memory'} must be at least the ${SANDBOX_RESOURCE_TIER_LABELS[lower.tier]}.`,
        });
      }
      lower = { tier, value };
    }
  }
}

/**
 * Stored sandbox resource limits of the organization's policy or of a
 * project. CPU and memory have three tiers; disk and processes cannot be
 * resized live, so they have one cap. The organization sets each tier up to
 * the installation ceiling; an absent tier has the installation's value. A
 * project can only lower what the organization gives. Within one scope, the
 * values it sets must be ordered: default ≤ autoApproveMax ≤ approvalMax.
 * Every previously valid value parses: the approval maximum minimum is a
 * write-time check ({@link sandboxApprovalMaxRefusals}), so a cap migrated
 * from an older policy stays readable and enforced.
 */
export const SandboxResourceLimitsSchema = SandboxResourceFieldsSchema.superRefine(checkTierOrder);

/**
 * Sandbox resource limits as written by a project settings update: the
 * stored shape plus the approval maximum minimum. Policy updates check the
 * minimum in the policy service, against the stored value.
 */
export const SandboxResourceLimitsInputSchema = SandboxResourceFieldsSchema.superRefine(
  (limits, context) => {
    for (const { resource, message } of sandboxApprovalMaxRefusals(limits)) {
      context.addIssue({ code: 'custom', path: ['approvalMax', resource], message });
    }
    checkTierOrder(limits, context);
  },
);

/** Limits that may be lowered by an organization or project. */
export type SandboxResourceLimits = z.infer<typeof SandboxResourceLimitsSchema>;

/** Effective CPU and memory of each tier after every scope and the installation ceiling. */
export const ResolvedSandboxTiersSchema = z.object({
  default: SandboxComputeLimitsSchema,
  autoApproveMax: SandboxComputeLimitsSchema,
  approvalMax: SandboxComputeLimitsSchema,
});

/** Effective tiers, see {@link ResolvedSandboxTiersSchema}. */
export type ResolvedSandboxTiers = z.infer<typeof ResolvedSandboxTiersSchema>;

/**
 * Bounds shown next to the tier fields of the organization's policy: the
 * installation's physical ceiling (`ORCH_SANDBOX_RESOURCE_MAX`, read-only),
 * which no tier may exceed, and in `inherited` the tiers a policy that sets
 * none gets from the installation.
 */
export const SandboxResourceBoundsSchema = z.object({
  ceiling: SandboxComputeLimitsSchema,
  inherited: ResolvedSandboxTiersSchema,
});

/** Bounds for the tier fields, see {@link SandboxResourceBoundsSchema}. */
export type SandboxResourceBounds = z.infer<typeof SandboxResourceBoundsSchema>;

/** Most approvals a policy layer can require before a pull request merges. */
export const MAX_APPROVALS_TO_MERGE = 10;

/** Most teams an organization policy can name in `teamApprovalsToMerge`. */
export const MAX_TEAM_APPROVAL_POLICIES = 200;

/** Schema of a number of approvals to merge, 0 (none) to {@link MAX_APPROVALS_TO_MERGE}. */
export const ApprovalsToMergeSchema = z.int().min(0).max(MAX_APPROVALS_TO_MERGE);

/**
 * A full policy replacement. Omitted fields add no restriction. Empty allowlists deny all entries.
 *
 * @remarks
 * `approvalsToMerge` is the number of distinct approvals of a pull request's
 * current head that every merge from the product needs. `teamApprovalsToMerge`
 * holds the team layer: a team's number applies to the projects the team is
 * granted on. A team and a project tighten, never loosen: see
 * {@link effectiveApprovalsToMerge}.
 *
 * `allowedExtraHosts` says whether projects can add their own hosts to what
 * their restricted sandboxes reach: left out, they can; `[]`, they cannot.
 * It used to be a list of patterns the added hosts had to match; a request
 * may only send `[]` now, and a stored list is read as left out (see
 * {@link StoredOrganizationPolicySchema} and {@link projectsCanAddHosts}).
 * The field keeps its name and type so that a server of the previous
 * version reads and writes the stored value during a rolling upgrade.
 */
export const OrganizationPolicySchema = z.strictObject({
  allowedAgents: z.array(AgentDriverIdSchema).max(20).optional(),
  allowedModels: z.partialRecord(AgentDriverIdSchema, z.array(ModelIdSchema).max(100)).optional(),
  maxApprovalMode: ApprovalModeSchema.optional(),
  requireRestrictedEgress: z.boolean().optional(),
  requireHardenedSandbox: z.boolean().optional(),
  allowedExtraHosts: z
    .array(EgressRuleTextSchema)
    .max(100)
    .refine(
      (hosts) => hosts.length === 0,
      'Leave out allowedExtraHosts to let projects add their own hosts, or send [] to forbid it',
    )
    .optional(),
  sandboxResources: SandboxResourceLimitsSchema.optional(),
  /**
   * Moved to Settings › Sandboxes › Running at once: a request may still
   * send it empty (the former Policies form), a limit in it is refused.
   */
  sandboxConcurrency: SandboxConcurrencySchema.optional(),
  allowedImageRegistries: z.array(SandboxRegistrySchema).max(100).optional(),
  allowDockerfileBuilds: z.boolean().optional(),
  requirePullRequestReview: z.boolean().optional(),
  allowedMcpServers: ProjectMcpServersSchema.optional(),
  allowAnonymousArtifactLinks: z.boolean().optional(),
  approvalsToMerge: ApprovalsToMergeSchema.optional(),
  teamApprovalsToMerge: z
    .record(IdSchema, ApprovalsToMergeSchema)
    .refine(
      (teams) => Object.keys(teams).length <= MAX_TEAM_APPROVAL_POLICIES,
      `At most ${String(MAX_TEAM_APPROVAL_POLICIES)} teams`,
    )
    .optional(),
});

/** The organization's policy, the one policy layer of an installation. */
export type OrganizationPolicy = z.infer<typeof OrganizationPolicySchema>;

/**
 * Fields an earlier version kept in a policy, dropped when a stored one is
 * read: `allowedAgentExecutionModes` (the removed agent host mode) and
 * `sandboxConcurrency` (moved to Settings › Sandboxes › Running at once,
 * migration `running-at-once`), which a server of the previous version can
 * still write during a rolling upgrade.
 */
export const RETIRED_POLICY_FIELDS = ['allowedAgentExecutionModes', 'sandboxConcurrency'] as const;

/**
 * Reads a policy as stored, by this version or an earlier one: like
 * {@link OrganizationPolicySchema}, after dropping the
 * {@link RETIRED_POLICY_FIELDS} and a non-empty `allowedExtraHosts` list (the
 * former pattern list, which a server of the previous version can still
 * write: read as "projects can add their own hosts", as the migration
 * `project-hosts-checkbox` turned stored lists). Requests still use the
 * strict schema.
 */
export const StoredOrganizationPolicySchema = z.preprocess((value) => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;
  const retired = new Set<string>(RETIRED_POLICY_FIELDS);
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).filter(
      ([field, entry]) =>
        !retired.has(field) &&
        !(field === 'allowedExtraHosts' && Array.isArray(entry) && entry.length > 0),
    ),
  );
}, OrganizationPolicySchema);

/**
 * Tells whether a policy lets projects add their own hosts to what their
 * restricted sandboxes reach (Settings › Network, "Projects can add their
 * own hosts").
 *
 * @param policy - A policy, as {@link StoredOrganizationPolicySchema} reads it.
 * @returns False only when `allowedExtraHosts` is `[]`.
 */
export function projectsCanAddHosts(
  policy: Pick<OrganizationPolicy, 'allowedExtraHosts'>,
): boolean {
  return policy.allowedExtraHosts === undefined || policy.allowedExtraHosts.length > 0;
}

/**
 * A project setting that prevents new sessions under the current policy.
 * `scope` is always `organization` now; `instance` stays readable for the
 * answers of an older server.
 */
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
  /** Read like a stored policy: a server of the previous version may answer. */
  policy: StoredOrganizationPolicySchema,
  /**
   * Always empty: the instance defaults were folded into the organization's
   * policy. Still sent for one release, for clients that read it.
   */
  instanceDefaults: StoredOrganizationPolicySchema,
  /** Always sent by current servers; optional so older responses still parse. */
  sandboxResourceBounds: SandboxResourceBoundsSchema.optional(),
  affectedProjects: z.array(
    z.object({
      id: IdSchema,
      name: z.string(),
      violations: z.array(PolicyViolationSchema),
    }),
  ),
});

/** Response from the organization policy settings endpoints. */
export type PolicySettings = z.infer<typeof PolicySettingsSchema>;

/**
 * The policy constraints that apply to a project: one layer, the
 * organization's policy. Kept as a list because the checks take one.
 */
export const PolicyLayersSchema = z.array(
  z.object({ scope: PolicyViolationSchema.shape.scope, policy: StoredOrganizationPolicySchema }),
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

/** Where a number of approvals to merge comes from. */
export const ApprovalsSourceSchema = z.object({
  scope: z.enum(['instance', 'organization', 'team', 'project']),
  /** The team's name for a team layer; null otherwise. */
  name: z.string().max(200).nullable(),
  approvals: ApprovalsToMergeSchema,
});

/** A layer's number of approvals to merge, see {@link ApprovalsSourceSchema}. */
export type ApprovalsSource = z.infer<typeof ApprovalsSourceSchema>;

/**
 * The approvals a merge needs under every layer: the organization, the
 * teams granted on the project, and the project. The largest number wins,
 * so a lower layer tightens and never loosens.
 *
 * @param layers - The organization's policy.
 * @param teams - The teams granted on the project, with their names.
 * @param project - The project's own number, or null.
 * @returns The number, and the layers that set one (0 included), in order.
 */
export function effectiveApprovalsToMerge(
  layers: PolicyLayers,
  teams: readonly { id: string; name: string }[],
  project: number | null,
): { required: number; sources: ApprovalsSource[] } {
  const sources: ApprovalsSource[] = [];
  for (const { scope, policy } of layers) {
    if (policy.approvalsToMerge !== undefined) {
      sources.push({ scope, name: null, approvals: policy.approvalsToMerge });
    }
  }
  const organization = layers.find(({ scope }) => scope === 'organization')?.policy;
  for (const team of teams) {
    const approvals = organization?.teamApprovalsToMerge?.[team.id];
    if (approvals !== undefined) sources.push({ scope: 'team', name: team.name, approvals });
  }
  if (project !== null) sources.push({ scope: 'project', name: null, approvals: project });
  return { required: Math.max(0, ...sources.map(({ approvals }) => approvals)), sources };
}
