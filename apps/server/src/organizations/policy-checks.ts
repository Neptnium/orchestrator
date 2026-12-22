import {
  type ApprovalsSource,
  effectiveApprovalsToMerge,
  agentAllowlistViolation,
  formatSandboxMemory,
  formatSandboxMemoryLimit,
  SANDBOX_RESOURCE_TIER_LABELS,
  SANDBOX_RESOURCE_TIERS,
  SANDBOX_TIER_RESOURCES,
  type ResolvedSandboxTiers,
  type SandboxComputeLimits,
  type SandboxResourceTier,
  approvalModeRank,
  sandboxImageRegistry,
  SESSION_ROLES,
  type PolicyLayers,
  type PolicyViolation,
  type ProjectMcpServer,
  type ProjectSandboxSize,
  projectsCanAddHosts,
  type ProjectSandboxImage,
  type ProjectSettings,
  type RoleAgent,
  type SandboxResourceLimits,
  type SandboxProfile,
} from '@app/protocol';
import { apiError } from '../common/api-error.js';
import type { AppConfig } from '../config/config.js';
import type { DbOrTx } from '../db/database.js';
import type { SandboxResources } from '../sandbox/sandbox-provider.js';
import type { SandboxSettings } from '../sandboxes/sandbox-settings.js';

// CPU and memory are tiers; disk and processes have one cap, the workspace's.
const RESOURCE_FIELDS = ['diskBytes', 'pidsLimit'] as const;

/** Resolves the installation profile with any stricter policy that applies.
 * @param layers - Policies applying to the sandbox.
 * @param fallback - Configured installation profile.
 * @returns The profile to use for sandbox creation.
 */
export function sandboxProfileFor(layers: PolicyLayers, fallback: SandboxProfile): SandboxProfile {
  return layers.some(({ policy }) => policy.requireHardenedSandbox === true)
    ? 'hardened'
    : fallback;
}

/**
 * Reads policy constraints on an agent selection.
 * @param layers - Applicable policies.
 * @param agent - The resolved settings or explicitly selected fields.
 * @returns The constraints that refuse the selection.
 */
export function agentPolicyViolations(
  layers: PolicyLayers,
  agent: Pick<RoleAgent, 'driver'> & Partial<RoleAgent>,
): PolicyViolation[] {
  const violations: PolicyViolation[] = [];
  if (agent.model !== undefined) {
    const refusal = agentAllowlistViolation(layers, agent.driver, agent.model);
    if (refusal !== undefined) violations.push(refusal);
  }
  for (const { scope, policy } of layers) {
    if (
      agent.approvalMode !== undefined &&
      policy.maxApprovalMode !== undefined &&
      approvalModeRank(agent.approvalMode) > approvalModeRank(policy.maxApprovalMode)
    ) {
      violations.push({
        scope,
        policy: 'maxApprovalMode',
        field: 'approvalMode',
        message: `The ${scope} policy caps approval mode at ${policy.maxApprovalMode} (requested ${agent.approvalMode}).`,
      });
    }
  }
  return violations;
}

/**
 * Gives the project egress additions the current policies let through,
 * including for running sandboxes: all of them, or none when a policy says
 * projects cannot add their own hosts ({@link projectsCanAddHosts}).
 * @param layers - Applicable policies.
 * @param hosts - Project egress rules.
 * @returns The rules that apply.
 */
export function allowedProjectHosts(layers: PolicyLayers, hosts: string[]): string[] {
  return layers.every(({ policy }) => projectsCanAddHosts(policy)) ? hosts : [];
}

/**
 * Checks the normalized custom image source before any pull or build.
 * @param layers - Applicable policies.
 * @param image - Project-supplied source. The installation-managed base is trusted.
 * @returns The reasons a source is forbidden.
 */
export function imagePolicyViolations(
  layers: PolicyLayers,
  image: ProjectSandboxImage | null,
): PolicyViolation[] {
  return layers.flatMap(({ scope, policy }): PolicyViolation[] => {
    if (image?.kind === 'dockerfile' && policy.allowDockerfileBuilds === false) {
      return [
        {
          scope,
          policy: 'allowDockerfileBuilds',
          field: 'sandboxImage',
          message: `The ${scope} policy forbids Dockerfile builds (requested ${image.path}).`,
        },
      ];
    }
    if (image?.kind === 'image' && policy.allowedImageRegistries !== undefined) {
      const registry = sandboxImageRegistry(image.reference);
      if (!policy.allowedImageRegistries.includes(registry)) {
        return [
          {
            scope,
            policy: 'allowedImageRegistries',
            field: 'sandboxImage',
            message: `Registry ${registry} for ${image.reference} is outside the ${scope} policy allowlist.`,
          },
        ];
      }
    }
    return [];
  });
}

/**
 * Checks MCP declarations against the exact normalized configurations in each allowlist.
 * @param layers - Applicable policies.
 * @param servers - Declarations to expose to the runner.
 * @returns Reasons a declaration is forbidden.
 */
export function mcpPolicyViolations(
  layers: PolicyLayers,
  servers: readonly ProjectMcpServer[],
): PolicyViolation[] {
  return layers.flatMap(({ scope, policy }) => {
    if (policy.allowedMcpServers === undefined) return [];
    const allowed = new Set(policy.allowedMcpServers.map((server) => JSON.stringify(server)));
    return servers
      .filter((server) => !allowed.has(JSON.stringify(server)))
      .map(({ name }) => ({
        scope,
        policy: 'allowedMcpServers',
        field: `mcpServers.${name}`,
        message: `MCP server ${name} and its configuration are outside the ${scope} policy allowlist.`,
      }));
  });
}

/**
 * Checks stored project settings, including effective role defaults.
 * @param layers - Applicable policies.
 * @param settings - Project settings with legacy defaults filled in.
 * @param config - Deployment capabilities and defaults.
 * @param sandbox - The installation's sandbox settings (its process limit).
 * @returns The violations that would block a session.
 */
export function projectPolicyViolations(
  layers: PolicyLayers,
  settings: ProjectSettings | null,
  config: AppConfig,
  sandbox: Pick<SandboxSettings, 'pidsLimit'>,
): PolicyViolation[] {
  const violations = [
    ...imagePolicyViolations(layers, settings?.sandboxImage ?? null),
    ...mcpPolicyViolations(layers, settings?.mcpServers ?? []),
    ...(settings === null
      ? []
      : SESSION_ROLES.flatMap((role) =>
          agentPolicyViolations(layers, settings.agents[role]).map((violation) => ({
            ...violation,
            field: `agents.${role}.${violation.field}`,
            message: `${role}: ${violation.message}`,
          })),
        )),
  ];
  for (const { scope, policy } of layers) {
    if (
      policy.requireRestrictedEgress === true &&
      (config.egress.mode !== 'restricted' || config.sandbox.provider !== 'docker')
    ) {
      violations.push({
        scope,
        policy: 'requireRestrictedEgress',
        field: 'egress.mode',
        message: `The ${scope} policy requires the server's restricted egress mode.`,
      });
    }
    if (
      policy.requireHardenedSandbox === true &&
      config.sandbox.provider === 'kubernetes' &&
      (config.sandbox.kubernetes.podPidsLimit === undefined ||
        config.sandbox.kubernetes.podPidsLimit > sandbox.pidsLimit)
    ) {
      violations.push({
        scope,
        policy: 'requireHardenedSandbox',
        field: 'sandboxProfile',
        message: `The ${scope} policy requires hardened sandboxes. Set ORCH_KUBERNETES_POD_PIDS_LIMIT to the kubelet limit on sandbox nodes.`,
      });
    }
    if (!projectsCanAddHosts(policy)) {
      for (const host of settings?.egress.allowedHosts ?? []) {
        violations.push({
          scope,
          policy: 'allowedExtraHosts',
          field: 'egress.allowedHosts',
          message: `Extra host rule ${host} is not allowed: the ${scope} policy does not let projects add their own hosts.`,
        });
      }
    }
    for (const resource of RESOURCE_FIELDS) {
      if (policy.sandboxResources?.[resource] === undefined) continue;
      if (!supportsCap(config, resource)) {
        violations.push({
          scope,
          policy: 'sandboxResources',
          field: `sandboxResources.${resource}`,
          message: `The sandbox provider cannot enforce the ${scope} policy limit on ${resource}.`,
        });
      }
    }
  }
  return violations;
}

/**
 * Whether this deployment can enforce a per-sandbox resource cap.
 * @param config - Server configuration.
 * @param resource - The requested resource.
 * @returns True when the runtime can apply the cap.
 */
export function supportsCap(
  config: AppConfig,
  resource: keyof SandboxComputeLimits | (typeof RESOURCE_FIELDS)[number],
): boolean {
  if (resource === 'diskBytes') {
    return (
      config.sandbox.provider === 'kubernetes' &&
      config.sandbox.kubernetes.volumeQuotaEnforced === true
    );
  }
  if (resource === 'pidsLimit') return config.sandbox.provider === 'docker';
  return true;
}

/**
 * The scope that set an effective tier value. `instance` is no longer
 * produced: the instance defaults were folded into the organization's policy.
 */
export type SandboxTierSource = 'installation' | 'instance' | 'organization' | 'project';

/** Effective tiers and, per tier and resource, the scope that set the value. */
export interface SandboxTierResolution {
  /** Effective CPU and memory of each tier. */
  tiers: ResolvedSandboxTiers;
  /** Scope responsible for each value, used to name it in refusals. */
  sources: Record<SandboxResourceTier, Record<keyof SandboxComputeLimits, SandboxTierSource>>;
}

type Candidate = readonly [value: number, source: SandboxTierSource];

function lowest(candidates: readonly (Candidate | undefined)[]): Candidate {
  let best: Candidate = [Infinity, 'installation'];
  for (const candidate of candidates) {
    if (candidate !== undefined && candidate[0] < best[0]) best = candidate;
  }
  return best;
}

/**
 * Resolves the three CPU and memory tiers of a sandbox.
 *
 * The organization's policy sets each tier up to the installation ceiling
 * (`sandboxes.resourceMax`, Settings › Sandboxes). An unset default is the
 * installation's starting value (`sandboxes.defaultCpus`,
 * `sandboxes.defaultMemoryBytes`), an unset
 * automatic maximum is the larger of that starting value and the
 * organization's default, and an unset approval maximum is the ceiling.
 * Each tier is capped by the one above it, so default ≤ autoApproveMax ≤
 * approvalMax ≤ ceiling always holds.
 *
 * A project sets only its starting size, which replaces the workspace's
 * default: lower or higher, up to the automatic approval maximum. A stored
 * value above it (the workspace lowered its maximum since) is clamped here,
 * so a sandbox still starts. The automatic and approval maximums are the
 * workspace's alone.
 *
 * @remarks
 * The organization's policy is the only policy layer: the instance defaults
 * that used to set the tiers were folded into it (migration
 * `merge-instance-policy`), with values chosen so that every tier resolves
 * as it did with two layers.
 * @param layers - The applicable policy.
 * @param settings - The project's starting size, if any.
 * @param sandbox - Installation starting values and ceiling.
 * @returns The effective tiers with the scope of each value.
 */
export function resolveSandboxTiers(
  layers: PolicyLayers,
  settings: ProjectSandboxSize | undefined,
  sandbox: Pick<SandboxSettings, 'cpus' | 'memoryBytes' | 'resourceMax'>,
): SandboxTierResolution {
  const organization = layers.find(({ scope }) => scope === 'organization')?.policy
    .sandboxResources;
  const from = (
    limits: SandboxResourceLimits | undefined,
    tier: SandboxResourceTier,
    resource: keyof SandboxComputeLimits,
  ): Candidate | undefined => {
    const value = limits?.[tier]?.[resource];
    return value === undefined ? undefined : [value, 'organization'];
  };
  const resolution: SandboxTierResolution = {
    tiers: {
      default: { cpus: 0, memoryBytes: 0 },
      autoApproveMax: { cpus: 0, memoryBytes: 0 },
      approvalMax: { cpus: 0, memoryBytes: 0 },
    },
    sources: {
      default: { cpus: 'installation', memoryBytes: 'installation' },
      autoApproveMax: { cpus: 'installation', memoryBytes: 'installation' },
      approvalMax: { cpus: 'installation', memoryBytes: 'installation' },
    },
  };
  for (const resource of SANDBOX_TIER_RESOURCES) {
    const own = (tier: SandboxResourceTier) => from(organization, tier, resource);
    const ceiling: Candidate = [sandbox.resourceMax[resource], 'installation'];
    const installation: Candidate = [sandbox[resource], 'installation'];
    const seed = own('default') ?? installation;
    const approval = lowest([own('approvalMax'), ceiling]);
    const auto = lowest([
      own('autoApproveMax') ?? (seed[0] > installation[0] ? seed : installation),
      approval,
    ]);
    const requested = settings?.default?.[resource];
    // The project's own value wins a tie with the maximum: it is what applies.
    const start = lowest([requested === undefined ? seed : [requested, 'project'], auto]);
    for (const [tier, [value, source]] of [
      ['default', start],
      ['autoApproveMax', auto],
      ['approvalMax', approval],
    ] as const) {
      resolution.tiers[tier][resource] = value;
      resolution.sources[tier][resource] = source;
    }
  }
  return resolution;
}

/**
 * Lists the tier values of the organization's policy above the installation
 * ceiling, the only bound a policy has.
 * @param limits - Policy limits being saved.
 * @param ceiling - The installation ceiling.
 * @returns Messages naming the tier, the resource and both values.
 */
export function sandboxTierRefusals(
  limits: SandboxResourceLimits | undefined,
  ceiling: SandboxComputeLimits,
): string[] {
  return SANDBOX_RESOURCE_TIERS.flatMap((tier) =>
    SANDBOX_TIER_RESOURCES.flatMap((resource) => {
      const value = limits?.[tier]?.[resource];
      const maximum = ceiling[resource];
      if (value === undefined || value <= maximum) return [];
      const name = resource === 'cpus' ? 'CPU' : 'memory';
      const shown = (amount: number) =>
        resource === 'cpus' ? `${String(amount)} vCPU` : formatSandboxMemory(amount);
      return [
        `The ${SANDBOX_RESOURCE_TIER_LABELS[tier]} ${name} (${shown(value)}) is above the installation ceiling (${shown(maximum)}).`,
      ];
    }),
  );
}

/**
 * Refuses a project starting size above the workspace's automatic approval
 * maximum (Settings › Sandboxes › Size), which is never above the largest
 * sandbox the server allows. A value equal to the stored one is accepted:
 * when the workspace lowers its maximum later, the stored value is clamped
 * at read ({@link resolveSandboxTiers}) and saving another field keeps it.
 * @param layers - The applicable policy.
 * @param size - The starting size being saved.
 * @param previous - The stored starting size.
 * @param sandbox - Installation starting values and ceiling.
 * @returns One plain message per refused resource, naming the limit and where it is set.
 */
export function projectStartingSizeRefusals(
  layers: PolicyLayers,
  size: ProjectSandboxSize | undefined,
  previous: ProjectSandboxSize | undefined,
  sandbox: Pick<SandboxSettings, 'cpus' | 'memoryBytes' | 'resourceMax'>,
): string[] {
  const maximum = resolveSandboxTiers(layers, undefined, sandbox).tiers.autoApproveMax;
  return SANDBOX_TIER_RESOURCES.flatMap((resource) => {
    const value = size?.default?.[resource];
    if (value === undefined || value === previous?.default?.[resource]) return [];
    if (value <= maximum[resource]) return [];
    const shown = (amount: number) =>
      resource === 'cpus' ? `${String(amount)} vCPU` : formatSandboxMemory(amount);
    // The limit as the GiB field can save it, not rounded above it.
    const limit =
      resource === 'cpus' ? shown(maximum[resource]) : formatSandboxMemoryLimit(maximum[resource]);
    return [
      `A project's sandboxes can start with ${limit} of ${resource === 'cpus' ? 'CPU' : 'memory'} at most (requested ${shown(value)}): the automatic approval maximum, set in Settings › Sandboxes › Size.`,
    ];
  });
}

/**
 * Resolves the limits passed to the sandbox provider and custom build.
 * @param layers - Applicable policies.
 * @param settings - The project's starting size, if any.
 * @param config - Deployment capabilities (the volume size of Kubernetes sandboxes).
 * @param sandbox - The installation's sandbox settings.
 * @returns The starting CPU and memory and the workspace's disk and process limits.
 */
export function sandboxResourcesFor(
  layers: PolicyLayers,
  settings: ProjectSandboxSize | undefined,
  config: AppConfig,
  sandbox: Pick<SandboxSettings, 'cpus' | 'memoryBytes' | 'resourceMax' | 'pidsLimit'>,
): SandboxResources {
  const limit = (field: (typeof RESOURCE_FIELDS)[number], fallback: number) =>
    Math.min(fallback, ...layers.map(({ policy }) => policy.sandboxResources?.[field] ?? Infinity));
  const diskBytes = limit('diskBytes', Infinity);
  const starting = resolveSandboxTiers(layers, settings, sandbox).tiers.default;
  return {
    cpus: starting.cpus,
    memoryBytes: starting.memoryBytes,
    pidsLimit: limit('pidsLimit', sandbox.pidsLimit),
    ...(Number.isFinite(diskBytes)
      ? { diskBytes: Math.min(diskBytes, config.sandbox.kubernetes.volumeMiB * 1024 ** 2) }
      : {}),
  };
}

/**
 * Refuses an action with a structured reason identifying the scope and policy.
 * @param violations - Policy constraints that apply.
 * @throws HttpException 403 when a policy forbids the action.
 */
export function requirePolicy(violations: PolicyViolation[]): void {
  if (violations.length === 0) return;
  throw apiError(403, violations.map(({ message }) => message).join(' '), {
    code: 'policy_violation',
    violations,
  });
}

/**
 * Checks the policy's limit on anonymous artifact links.
 * @param layers - The applicable policy.
 * @returns Whether the policy permits anonymous publication.
 */
export function allowsAnonymousArtifactLinks(layers: PolicyLayers): boolean {
  return layers.every(({ policy }) => policy.allowAnonymousArtifactLinks !== false);
}

/**
 * The approvals a merge of a project's pull request needs: the instance and
 * organization policies, the teams granted on the project
 * (`project_team_grants`), and the project's own number; the largest wins.
 *
 * @param db - Connection or transaction.
 * @param layers - Instance and organization policies.
 * @param projectId - The project, or null for a session without one.
 * @param project - The project's own number, or null.
 * @returns The number and the layers that set one.
 */
export async function mergeApprovalsFor(
  db: DbOrTx,
  layers: PolicyLayers,
  projectId: string | null,
  project: number | null,
): Promise<{ required: number; sources: ApprovalsSource[] }> {
  const teams =
    projectId === null
      ? []
      : await db
          .selectFrom('project_team_grants')
          .innerJoin('teams', 'teams.id', 'project_team_grants.team_id')
          .select(['teams.id', 'teams.name'])
          .where('project_team_grants.project_id', '=', projectId)
          .orderBy('teams.name')
          .orderBy('teams.id')
          .execute();
  return effectiveApprovalsToMerge(layers, teams, project);
}
