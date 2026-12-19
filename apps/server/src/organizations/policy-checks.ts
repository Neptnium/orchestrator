import {
  agentAllowlistViolation,
  approvalModeRank,
  parseEgressRule,
  sandboxImageRegistry,
  SESSION_ROLES,
  type AgentExecutionMode,
  type EgressRule,
  type PolicyLayers,
  type PolicyViolation,
  type ProjectMcpServer,
  type ProjectSandboxImage,
  type ProjectSettings,
  type RoleAgent,
  type SandboxResourceLimits,
  type SandboxProfile,
} from '@app/protocol';
import { apiError } from '../common/api-error.js';
import type { AppConfig } from '../config/config.js';
import type { SandboxResources } from '../sandbox/sandbox-provider.js';

const RESOURCE_FIELDS = ['cpus', 'memoryBytes', 'diskBytes', 'pidsLimit'] as const;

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

function coversHost(upper: EgressRule, lower: EgressRule): boolean {
  if (!upper.wildcard) return !lower.wildcard && upper.host === lower.host;
  return lower.host.endsWith(`.${upper.host}`) || (lower.wildcard && upper.host === lower.host);
}

function allowedHost(upper: string[], text: string): boolean {
  const lower = parseEgressRule(text);
  if (lower === null) return false;
  const rules = upper.map(parseEgressRule);
  const ports = lower.port === null ? [80, 443] : [lower.port];
  return ports.every((port) =>
    rules.some(
      (rule) =>
        rule !== null &&
        coversHost(rule, lower) &&
        (rule.port === port || (rule.port === null && (port === 80 || port === 443))),
    ),
  );
}

/**
 * Filters project egress additions against the current policies, including for running sandboxes.
 * @param layers - Applicable policies.
 * @param hosts - Project egress rules.
 * @returns Rules fully covered at every scope.
 */
export function allowedProjectHosts(layers: PolicyLayers, hosts: string[]): string[] {
  return hosts.filter((host) =>
    layers.every(
      ({ policy }) =>
        policy.allowedExtraHosts === undefined || allowedHost(policy.allowedExtraHosts, host),
    ),
  );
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
 * @param executionMode - The mode recorded on a session that already exists.
 * @returns The violations that would block a session.
 */
export function projectPolicyViolations(
  layers: PolicyLayers,
  settings: ProjectSettings | null,
  config: AppConfig,
  executionMode: AgentExecutionMode = settings?.agentExecutionMode ?? config.agentHost.defaultMode,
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
      policy.allowedAgentExecutionModes !== undefined &&
      !policy.allowedAgentExecutionModes.includes(executionMode)
    ) {
      violations.push({
        scope,
        policy: 'allowedAgentExecutionModes',
        field: 'agentExecutionMode',
        message: `Agent execution mode ${executionMode} is outside the ${scope} policy allowlist.`,
      });
    }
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
        config.sandbox.kubernetes.podPidsLimit > config.sandbox.pidsLimit)
    ) {
      violations.push({
        scope,
        policy: 'requireHardenedSandbox',
        field: 'sandboxProfile',
        message: `The ${scope} policy requires hardened sandboxes. Set ORCH_KUBERNETES_POD_PIDS_LIMIT to the kubelet limit on sandbox nodes.`,
      });
    }
    const allowed = policy.allowedExtraHosts;
    for (const host of settings?.egress.allowedHosts ?? []) {
      if (allowed !== undefined && !allowedHost(allowed, host)) {
        violations.push({
          scope,
          policy: 'allowedExtraHosts',
          field: 'egress.allowedHosts',
          message: `Extra host rule ${host} is outside the ${scope} policy allowlist.`,
        });
      }
    }
    for (const resource of RESOURCE_FIELDS) {
      const ceiling = policy.sandboxResources?.[resource];
      if (ceiling === undefined) continue;
      const requested = settings?.sandboxResources?.[resource];
      const field = `sandboxResources.${resource}`;
      if (requested !== undefined && requested > ceiling) {
        violations.push({
          scope,
          policy: 'sandboxResources',
          field,
          message: `The ${scope} policy caps ${resource} at ${String(ceiling)} (requested ${String(requested)}).`,
        });
      }
      if (!supportsCap(config, resource)) {
        violations.push({
          scope,
          policy: 'sandboxResources',
          field,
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
export function supportsCap(config: AppConfig, resource: keyof SandboxResourceLimits): boolean {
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
 * Resolves the limits passed to the sandbox provider and custom build.
 * @param layers - Applicable policies.
 * @param settings - Optional project overrides.
 * @param config - Installation resource limits.
 * @returns The smallest deployment, organization and project limits.
 */
export function sandboxResourcesFor(
  layers: PolicyLayers,
  settings: SandboxResourceLimits | undefined,
  config: AppConfig,
): SandboxResources {
  const limit = (field: keyof SandboxResourceLimits, fallback: number) =>
    Math.min(
      fallback,
      settings?.[field] ?? Infinity,
      ...layers.map(({ policy }) => policy.sandboxResources?.[field] ?? Infinity),
    );
  const diskBytes = limit('diskBytes', Infinity);
  return {
    cpus: limit('cpus', config.sandbox.cpus),
    memoryBytes: limit('memoryBytes', config.sandbox.memoryBytes),
    pidsLimit: limit('pidsLimit', config.sandbox.pidsLimit),
    ...(Number.isFinite(diskBytes)
      ? { diskBytes: Math.min(diskBytes, config.sandbox.kubernetes.volumeMiB * 1024 ** 2) }
      : {}),
  };
}

/**
 * Reads the organization policy's hard caps for sandbox allocations.
 * @param layers - Applicable policies in enforcement order.
 * @returns The organization caps, when the organization set them.
 */
export function organizationSandboxResourceCaps(
  layers: PolicyLayers,
): SandboxResourceLimits | undefined {
  return layers.find(({ scope }) => scope === 'organization')?.policy.sandboxResources;
}

/**
 * Resolves the automatic approval ceiling from the instance and project policies.
 * The environment's starting limits supply defaults for fields the instance
 * policy leaves unset. Organization hard caps are checked independently.
 * @param layers - Applicable policies, including the instance defaults.
 * @param settings - Optional project ceilings.
 * @param config - Installation defaults.
 * @returns The lowest automatic ceiling per resource.
 */
export function resourceApprovalCeiling(
  layers: PolicyLayers,
  settings: SandboxResourceLimits | undefined,
  config: AppConfig,
): Pick<SandboxResources, 'cpus' | 'memoryBytes'> {
  const instance = layers.find(({ scope }) => scope === 'instance')?.policy.sandboxResources;
  return {
    cpus: Math.min(instance?.cpus ?? config.sandbox.cpus, settings?.cpus ?? Infinity),
    memoryBytes: Math.min(
      instance?.memoryBytes ?? config.sandbox.memoryBytes,
      settings?.memoryBytes ?? Infinity,
    ),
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
 * Checks the instance and organization limits on anonymous artifact links.
 * @param layers - Policies in enforcement order.
 * @returns Whether every applicable scope permits anonymous publication.
 */
export function allowsAnonymousArtifactLinks(layers: PolicyLayers): boolean {
  return layers.every(({ policy }) => policy.allowAnonymousArtifactLinks !== false);
}
