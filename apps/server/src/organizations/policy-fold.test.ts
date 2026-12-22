import {
  type AgentDriverId,
  type EgressRule,
  type OrganizationPolicy,
  type PolicyLayers,
  type PolicyViolation,
  type ProjectSettings,
  type SandboxComputeLimits,
  type SandboxResourceLimits,
  type SandboxResourceTier,
  EgressRuleTextSchema,
  OrganizationPolicySchema,
  ProjectSettingsSchema,
  SANDBOX_TIER_RESOURCES,
  agentAllowlistViolation,
  effectiveApprovalsToMerge,
  parseEgressRule,
  defaultInstallationSettings,
} from '@app/protocol';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { type AppConfig, loadConfig } from '../config/config.js';
import { type SandboxSettings, sandboxSettingsFrom } from '../sandboxes/sandbox-settings.js';
import { sandboxesArea } from '../settings/areas/sandboxes.js';
import { foldInstancePolicy } from '../db/migrations/0938-merge-instance-policy.js';
import {
  type SandboxTierResolution,
  type SandboxTierSource,
  agentPolicyViolations,
  allowsAnonymousArtifactLinks,
  imagePolicyViolations,
  mcpPolicyViolations,
  projectPolicyViolations,
  resolveSandboxTiers,
  sandboxProfileFor,
  sandboxResourcesFor,
} from './policy-checks.js';

/*
 * One group per policy field. Each compares what the two layers decided
 * together (the instance defaults, then the organization's policy) with
 * what the folded policy decides alone, over every pair of sample values.
 */

const before = (instance: OrganizationPolicy, organization: OrganizationPolicy): PolicyLayers => [
  { scope: 'instance', policy: instance },
  { scope: 'organization', policy: organization },
];

/**
 * The policy schema of the release that ran the fold, when
 * `allowedExtraHosts` was a list of patterns (removed since: see the
 * migration `project-hosts-checkbox`).
 */
const FoldTimePolicySchema = OrganizationPolicySchema.extend({
  allowedExtraHosts: z.array(EgressRuleTextSchema).max(100).optional(),
});

/** The folded policy as the server of that release read it back: it must satisfy its schema. */
function fold(instance: OrganizationPolicy, organization: OrganizationPolicy): OrganizationPolicy {
  return FoldTimePolicySchema.parse(
    JSON.parse(JSON.stringify(foldInstancePolicy(instance, organization))),
  );
}

function coversHost(upper: EgressRule, lower: EgressRule): boolean {
  if (!upper.wildcard) return !lower.wildcard && upper.host === lower.host;
  return lower.host.endsWith(`.${upper.host}`) || (lower.wildcard && upper.host === lower.host);
}

/** Whether a pattern list let a project add a host, as the checks of that release decided. */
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

/** The project hosts every layer's pattern list let through, at the time of the fold. */
const foldTimeProjectHosts = (layers: PolicyLayers, hosts: string[]): string[] =>
  hosts.filter((host) =>
    layers.every(
      ({ policy }) =>
        policy.allowedExtraHosts === undefined || allowedHost(policy.allowedExtraHosts, host),
    ),
  );

const after = (instance: OrganizationPolicy, organization: OrganizationPolicy): PolicyLayers => [
  { scope: 'organization', policy: fold(instance, organization) },
];

/** Every pair of values, `undefined` (the field is not set) included. */
function pairs<Value>(values: readonly Value[]): [Value | undefined, Value | undefined][] {
  const all = [undefined, ...values];
  return all.flatMap((instance) =>
    all.map((organization) => [instance, organization] as const),
  ) as [Value | undefined, Value | undefined][];
}

function withField<Key extends keyof OrganizationPolicy>(
  key: Key,
  value: OrganizationPolicy[Key] | undefined,
): OrganizationPolicy {
  return value === undefined ? {} : { [key]: value };
}

/** Violations without the layer that raised them: one layer now raises what two did. */
const refused = (violations: readonly PolicyViolation[]) =>
  [...new Set(violations.map(({ policy, field }) => `${policy}:${field}`))].sort();

const config = (env: Record<string, string> = {}): AppConfig =>
  loadConfig({ ORCH_DATABASE_URL: 'postgres://unused', NODE_ENV: 'production', ...env });

/** The sandbox settings an installation with this configuration imports into the store. */
const sandboxOf = (appConfig: AppConfig): SandboxSettings =>
  sandboxSettingsFrom({ ...defaultInstallationSettings(), ...sandboxesArea.fromConfig(appConfig) });

const settings = (input: unknown = {}): ProjectSettings => ProjectSettingsSchema.parse(input);

describe('allowedAgents', () => {
  const drivers: AgentDriverId[] = ['claude-code', 'codex', 'fake'];
  it.each(
    pairs<AgentDriverId[]>([[], ['claude-code'], ['codex', 'fake'], ['claude-code', 'codex']]),
  )('instance %j, organization %j', (instance, organization) => {
    const layers = [withField('allowedAgents', instance), withField('allowedAgents', organization)];
    for (const driver of drivers) {
      expect(agentAllowlistViolation(after(layers[0]!, layers[1]!), driver, 'm')?.policy).toBe(
        agentAllowlistViolation(before(layers[0]!, layers[1]!), driver, 'm')?.policy,
      );
    }
  });
});

describe('allowedModels', () => {
  const lists = [
    {},
    { 'claude-code': ['a', 'b'] },
    { 'claude-code': ['b'], codex: ['x'] },
    { codex: [] },
  ] satisfies OrganizationPolicy['allowedModels'][];
  it.each(pairs<NonNullable<OrganizationPolicy['allowedModels']>>(lists))(
    'instance %j, organization %j',
    (instance, organization) => {
      const layers = [
        withField('allowedModels', instance),
        withField('allowedModels', organization),
      ];
      for (const driver of ['claude-code', 'codex'] as const) {
        for (const model of ['a', 'b', 'x', null]) {
          expect(
            agentAllowlistViolation(after(layers[0]!, layers[1]!), driver, model)?.policy,
            `${driver} ${String(model)}`,
          ).toBe(agentAllowlistViolation(before(layers[0]!, layers[1]!), driver, model)?.policy);
        }
      }
    },
  );
});

describe('maxApprovalMode', () => {
  const modes = ['approve_for_me', 'auto', 'auto_approve'] as const;
  it.each(pairs<(typeof modes)[number]>(modes))(
    'instance %s, organization %s',
    (instance, organization) => {
      const layers = [
        withField('maxApprovalMode', instance),
        withField('maxApprovalMode', organization),
      ];
      for (const approvalMode of modes) {
        const agent = { driver: 'claude-code' as const, approvalMode };
        expect(refused(agentPolicyViolations(after(layers[0]!, layers[1]!), agent))).toEqual(
          refused(agentPolicyViolations(before(layers[0]!, layers[1]!), agent)),
        );
      }
    },
  );
});

describe.each(['requireRestrictedEgress', 'requireHardenedSandbox'] as const)('%s', (field) => {
  it.each(pairs([true, false]))('instance %s, organization %s', (instance, organization) => {
    const layers = [withField(field, instance), withField(field, organization)];
    // An open-egress Kubernetes server without a pod PID limit breaks both requirements.
    const server = config({ ORCH_SANDBOX_PROVIDER: 'kubernetes' });
    expect(
      refused(
        projectPolicyViolations(
          after(layers[0]!, layers[1]!),
          settings(),
          server,
          sandboxOf(server),
        ),
      ),
    ).toEqual(
      refused(
        projectPolicyViolations(
          before(layers[0]!, layers[1]!),
          settings(),
          server,
          sandboxOf(server),
        ),
      ),
    );
    expect(sandboxProfileFor(after(layers[0]!, layers[1]!), 'standard')).toBe(
      sandboxProfileFor(before(layers[0]!, layers[1]!), 'standard'),
    );
  });
});

describe('requirePullRequestReview', () => {
  it.each(pairs([true, false]))('instance %s, organization %s', (instance, organization) => {
    const layers = [
      withField('requirePullRequestReview', instance),
      withField('requirePullRequestReview', organization),
    ];
    // `workerReviewRefusal` asks the git host when a layer requires a review.
    const required = (policies: PolicyLayers) =>
      policies.some(({ policy }) => policy.requirePullRequestReview === true);
    expect(required(after(layers[0]!, layers[1]!))).toBe(required(before(layers[0]!, layers[1]!)));
  });
});

describe('allowedExtraHosts', () => {
  const lists = [
    [],
    ['*.example.com'],
    ['pkgs.example.com', 'registry.corp.test:8443'],
    ['*.corp.example.com:443', 'example.com'],
    ['*.example.com:8443', '*.corp.test'],
  ];
  const probes = [
    'pkgs.example.com',
    'example.com',
    'a.corp.example.com',
    'a.corp.example.com:443',
    'a.corp.example.com:80',
    '*.corp.example.com',
    '*.example.com',
    'pkgs.example.com:8443',
    'registry.corp.test:8443',
    'registry.corp.test',
    'other.test',
  ];
  it.each(pairs<string[]>(lists))('instance %j, organization %j', (instance, organization) => {
    const layers = [
      withField('allowedExtraHosts', instance),
      withField('allowedExtraHosts', organization),
    ];
    // The matching of that release: today's checks only ask whether projects
    // can add hosts at all (`projectsCanAddHosts`).
    expect(foldTimeProjectHosts(after(layers[0]!, layers[1]!), probes)).toEqual(
      foldTimeProjectHosts(before(layers[0]!, layers[1]!), probes),
    );
  });

  it('keeps the text the administrator wrote, once, without a rule another one covers', () => {
    expect(
      fold(
        { allowedExtraHosts: ['*.Example.com', 'pkgs.example.com', '*.corp.test'] },
        {
          allowedExtraHosts: [
            'PKGS.example.com',
            '*.example.com',
            'a.example.com:443',
            'x.corp.test:80',
          ],
        },
      ).allowedExtraHosts,
    ).toEqual(['*.example.com', 'x.corp.test:80']);
  });

  it('leaves out a shared rule too long to be written, which only narrows the list', () => {
    const host = `${'a'.repeat(63)}.${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(57)}.io`;
    const folded = fold(
      { allowedExtraHosts: [`*.${host}`] },
      { allowedExtraHosts: ['*.io:65535'] },
    );
    expect(folded.allowedExtraHosts).toEqual([]);
  });
});

describe.each(['allowedImageRegistries'] as const)('%s', (field) => {
  const lists = [[], ['docker.io'], ['registry.example.com', 'docker.io'], ['ghcr.io']];
  it.each(pairs<string[]>(lists))('instance %j, organization %j', (instance, organization) => {
    const layers = [withField(field, instance), withField(field, organization)];
    for (const reference of ['node:24', 'registry.example.com/team/app:1', 'ghcr.io/acme/app']) {
      const image = { kind: 'image' as const, reference };
      expect(refused(imagePolicyViolations(after(layers[0]!, layers[1]!), image))).toEqual(
        refused(imagePolicyViolations(before(layers[0]!, layers[1]!), image)),
      );
    }
  });
});

describe('allowDockerfileBuilds', () => {
  it.each(pairs([true, false]))('instance %s, organization %s', (instance, organization) => {
    const layers = [
      withField('allowDockerfileBuilds', instance),
      withField('allowDockerfileBuilds', organization),
    ];
    const image = { kind: 'dockerfile' as const, path: 'Dockerfile' };
    expect(refused(imagePolicyViolations(after(layers[0]!, layers[1]!), image))).toEqual(
      refused(imagePolicyViolations(before(layers[0]!, layers[1]!), image)),
    );
  });
});

describe('allowedMcpServers', () => {
  const docs = {
    name: 'docs',
    type: 'http' as const,
    url: 'https://mcp.example.com',
    headers: [],
  };
  const files = {
    name: 'files',
    type: 'stdio' as const,
    command: 'files-mcp',
    args: [],
    env: [],
  };
  const other = { ...docs, url: 'https://other.example.com' };
  const servers = ProjectSettingsSchema.parse({ mcpServers: [docs, files] }).mcpServers;
  const [first, second] = servers;
  const lists = [
    [],
    [first!],
    [first!, second!],
    [ProjectSettingsSchema.parse({ mcpServers: [other] }).mcpServers[0]!],
  ];
  it.each(pairs(lists))('instance %j, organization %j', (instance, organization) => {
    const layers = [
      withField('allowedMcpServers', instance),
      withField('allowedMcpServers', organization),
    ];
    expect(refused(mcpPolicyViolations(after(layers[0]!, layers[1]!), servers))).toEqual(
      refused(mcpPolicyViolations(before(layers[0]!, layers[1]!), servers)),
    );
  });
});

describe('allowAnonymousArtifactLinks', () => {
  it.each(pairs([true, false]))('instance %s, organization %s', (instance, organization) => {
    const layers = [
      withField('allowAnonymousArtifactLinks', instance),
      withField('allowAnonymousArtifactLinks', organization),
    ];
    expect(allowsAnonymousArtifactLinks(after(layers[0]!, layers[1]!))).toBe(
      allowsAnonymousArtifactLinks(before(layers[0]!, layers[1]!)),
    );
  });
});

describe('approvalsToMerge', () => {
  it.each(pairs([0, 1, 3]))('instance %s, organization %s', (instance, organization) => {
    const layers = [
      withField('approvalsToMerge', instance),
      withField('approvalsToMerge', organization),
    ] as const;
    for (const project of [null, 0, 2, 5]) {
      expect(effectiveApprovalsToMerge(after(layers[0], layers[1]), project).required).toBe(
        effectiveApprovalsToMerge(before(layers[0], layers[1]), project).required,
      );
    }
  });

  it('left the approvals per team of its time in place, for the migration that removes them', () => {
    const team = '0b8f6c1e-4c0a-4d8e-9a57-5a1c2f3e4d5b';
    const organization = { approvalsToMerge: 1, teamApprovalsToMerge: { [team]: 2 } };
    expect(foldInstancePolicy({ approvalsToMerge: 3 }, organization)).toMatchObject({
      approvalsToMerge: 3,
      teamApprovalsToMerge: { [team]: 2 },
    });
  });
});

describe('sandboxConcurrency', () => {
  // `assertWithinBudgets` takes the lower of the two layers' caps, per field.
  const lower = (values: (number | undefined)[]) =>
    values.every((value) => value === undefined)
      ? null
      : Math.min(...values.map((value) => value ?? Infinity));
  it.each(pairs([{}, { perUser: 2 }, { perUser: 5, perProject: 1 }, { perProject: 4 }]))(
    'instance %j, organization %j',
    (instance, organization) => {
      const folded = fold(
        withField('sandboxConcurrency', instance),
        withField('sandboxConcurrency', organization),
      );
      for (const field of ['perUser', 'perProject'] as const) {
        expect(folded.sandboxConcurrency?.[field] ?? null).toBe(
          lower([instance?.[field], organization?.[field]]),
        );
      }
    },
  );
});

/* The tier resolver as it was with two layers, kept here to compare with. */
type Candidate = readonly [value: number, source: SandboxTierSource];

function lowest(candidates: readonly (Candidate | undefined)[]): Candidate {
  let best: Candidate = [Infinity, 'installation'];
  for (const candidate of candidates) {
    if (candidate !== undefined && candidate[0] < best[0]) best = candidate;
  }
  return best;
}

function legacyResolveSandboxTiers(
  layers: PolicyLayers,
  settings: SandboxResourceLimits | undefined,
  config: AppConfig,
): SandboxTierResolution {
  const instance = layers.find(({ scope }) => scope === 'instance')?.policy.sandboxResources;
  const scoped: { source: SandboxTierSource; limits: SandboxResourceLimits | undefined }[] = [
    ...layers
      .filter(({ scope }) => scope !== 'instance')
      .map(({ scope, policy }) => ({ source: scope, limits: policy.sandboxResources })),
    { source: 'project', limits: settings },
  ];
  const from = (tier: SandboxResourceTier, resource: keyof SandboxComputeLimits) =>
    scoped.map(({ source, limits }): Candidate | undefined => {
      const value = limits?.[tier]?.[resource];
      return value === undefined ? undefined : [value, source];
    });
  const own = (tier: SandboxResourceTier, resource: keyof SandboxComputeLimits) => {
    const value = instance?.[tier]?.[resource];
    return value === undefined ? undefined : ([value, 'instance'] as const);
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
    const ceiling: Candidate = [config.sandbox.resourceMax[resource], 'installation'];
    const seed: Candidate = own('default', resource) ?? [config.sandbox[resource], 'installation'];
    const approval = lowest([
      own('approvalMax', resource),
      ...from('approvalMax', resource),
      ceiling,
    ]);
    const auto = lowest([
      own('autoApproveMax', resource) ?? seed,
      ...from('autoApproveMax', resource),
      approval,
    ]);
    const start = lowest([seed, ...from('default', resource), auto]);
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

describe('sandboxResources', () => {
  const GIB = 1024 ** 3;
  const amounts = [undefined, 1, 2, 4, 8];
  type Tiers = [number | undefined, number | undefined, number | undefined];
  const ordered = (tiers: Tiers) => {
    const set = tiers.filter((value) => value !== undefined);
    return set.every((value, index) => index === 0 || value >= set[index - 1]!);
  };
  const every: Tiers[] = amounts
    .flatMap((start) =>
      amounts.flatMap((auto) => amounts.map((approval): Tiers => [start, auto, approval])),
    )
    .filter(ordered);
  /** The same amounts for CPU (cores) and memory (GiB), so both resources are compared. */
  const limits = ([start, auto, approval]: Tiers, extra: SandboxResourceLimits = {}) => {
    const tier = (value: number | undefined) =>
      value === undefined ? undefined : { cpus: value, memoryBytes: value * GIB };
    const result: SandboxResourceLimits = { ...extra };
    if (start !== undefined) result.default = tier(start);
    if (auto !== undefined) result.autoApproveMax = tier(auto);
    if (approval !== undefined) result.approvalMax = tier(approval);
    return result;
  };
  const servers = [
    { starting: 1, ceiling: 1 },
    { starting: 2, ceiling: 2 },
    { starting: 2, ceiling: 4 },
    { starting: 2, ceiling: 8 },
    { starting: 1, ceiling: 8 },
  ];
  const server = ({ starting, ceiling }: { starting: number; ceiling: number }) =>
    config({
      ORCH_SANDBOX_CPUS: String(starting),
      ORCH_SANDBOX_MEMORY_MB: String(starting * 1024),
      ORCH_SANDBOX_RESOURCE_MAX: JSON.stringify({ cpus: ceiling, memoryBytes: ceiling * GIB }),
    });
  const within = (
    tiers: Tiers,
    bounds: SandboxTierResolution['tiers'],
    names: SandboxResourceTier[],
  ) => tiers.every((value, index) => value === undefined || value <= bounds[names[index]!].cpus);
  const TIERS: SandboxResourceTier[] = ['default', 'autoApproveMax', 'approvalMax'];
  // A project sets only its starting size, which may now exceed the
  // workspace's (project-starting-size tests). Both resolvers agree at or
  // below every starting size here, which is what the fold must keep.
  const projects: Tiers[] = [
    [undefined, undefined, undefined],
    [1, undefined, undefined],
  ];

  it.each(servers)(
    'resolves every tier as the two layers did, starting at $starting with a ceiling of $ceiling',
    (installation) => {
      const appConfig = server(installation);
      const ceiling: SandboxTierResolution['tiers'] = {
        default: appConfig.sandbox.resourceMax,
        autoApproveMax: appConfig.sandbox.resourceMax,
        approvalMax: appConfig.sandbox.resourceMax,
      };
      let compared = 0;
      // Every policy the server accepted: instance tiers up to the ceiling,
      // organization tiers up to the instance tiers it inherited.
      for (const instanceTiers of every.filter((tiers) => within(tiers, ceiling, TIERS))) {
        const instance = { sandboxResources: limits(instanceTiers) };
        const inherited = legacyResolveSandboxTiers(
          [{ scope: 'instance', policy: instance }],
          undefined,
          appConfig,
        ).tiers;
        for (const organizationTiers of every.filter((tiers) => within(tiers, inherited, TIERS))) {
          const organization = { sandboxResources: limits(organizationTiers) };
          const folded = after(instance, organization);
          for (const project of projects) {
            const projectLimits = limits(project);
            expect(
              resolveSandboxTiers(folded, projectLimits, sandboxOf(appConfig)).tiers,
              JSON.stringify({ instanceTiers, organizationTiers, project }),
            ).toEqual(
              legacyResolveSandboxTiers(before(instance, organization), projectLimits, appConfig)
                .tiers,
            );
            compared += 1;
          }
        }
      }
      expect(compared).toBeGreaterThan(100);
    },
  );

  it('keeps the lower disk and process cap of the two layers', () => {
    const pidsServer = config();
    for (const [instance, organization] of pairs([
      { pidsLimit: 256 },
      { pidsLimit: 128, diskBytes: 10 * GIB },
      { diskBytes: 5 * GIB },
    ])) {
      const layers = [
        withField('sandboxResources', instance),
        withField('sandboxResources', organization),
      ] as const;
      const resources = (policies: PolicyLayers) => {
        const { pidsLimit, diskBytes } = sandboxResourcesFor(
          policies,
          undefined,
          pidsServer,
          sandboxOf(pidsServer),
        );
        return { pidsLimit, diskBytes };
      };
      // `legacy` only differs from the current resolver in the tiers, not in these caps.
      expect(resources(after(layers[0], layers[1]))).toEqual(
        resources(before(layers[0], layers[1])),
      );
      // A project no longer sets disk or processes: its starting size only.
      const project = settings({ sandboxResources: { default: { cpus: 1 } } });
      expect(
        refused(
          projectPolicyViolations(
            after(layers[0], layers[1]),
            project,
            pidsServer,
            sandboxOf(pidsServer),
          ),
        ),
      ).toEqual(
        refused(
          projectPolicyViolations(
            before(layers[0], layers[1]),
            project,
            pidsServer,
            sandboxOf(pidsServer),
          ),
        ),
      );
    }
  });

  it('stores tiers in order when the two layers disagree', () => {
    // Each layer was valid alone; together the organization's automatic
    // maximum caps the instance default.
    expect(
      fold(
        { sandboxResources: limits([4, 8, undefined]) },
        { sandboxResources: limits([undefined, 2, undefined]) },
      ).sandboxResources,
    ).toEqual(limits([2, 2, undefined]));
  });

  it('writes out the automatic maximum the instance default stood in for', () => {
    expect(fold({ sandboxResources: limits([4, undefined, 8]) }, {}).sandboxResources).toEqual(
      limits([4, 4, 8]),
    );
  });
});

describe('the fold', () => {
  it('changes nothing when the instance has no defaults', () => {
    const organization: OrganizationPolicy = {
      allowedAgents: ['claude-code'],
      sandboxResources: { default: { cpus: 1 }, pidsLimit: 128 },
      approvalsToMerge: 1,
    };
    expect(fold({}, organization)).toEqual(organization);
  });

  it('gives an organization without a policy the instance defaults', () => {
    const instance: OrganizationPolicy = {
      allowedAgents: ['claude-code'],
      maxApprovalMode: 'approve_for_me',
      requireRestrictedEgress: true,
      allowedExtraHosts: ['*.example.com'],
      sandboxConcurrency: { perUser: 3 },
      allowDockerfileBuilds: false,
      approvalsToMerge: 2,
    };
    expect(fold(instance, {})).toEqual(instance);
  });

  it('is stable: folding the defaults again changes nothing', () => {
    const instance: OrganizationPolicy = {
      allowedAgents: ['claude-code', 'codex'],
      allowedExtraHosts: ['*.example.com', '*.corp.test:8443'],
      sandboxResources: { default: { cpus: 2 }, approvalMax: { cpus: 8 }, pidsLimit: 512 },
      approvalsToMerge: 1,
    };
    const organization: OrganizationPolicy = {
      allowedAgents: ['codex'],
      allowedExtraHosts: ['pkgs.example.com', 'registry.corp.test:8443'],
      sandboxResources: { default: { cpus: 1 }, autoApproveMax: { cpus: 2 } },
    };
    const once = fold(instance, organization);
    expect(fold(instance, once)).toEqual(once);
  });

  it('is read with the limit of the previous version, whose servers still run during an upgrade', () => {
    const rules = (count: number) => Array.from({ length: count }, (_, i) => `h${String(i)}.test`);
    expect(FoldTimePolicySchema.safeParse({ allowedExtraHosts: rules(100) }).success).toBe(true);
    expect(FoldTimePolicySchema.safeParse({ allowedExtraHosts: rules(101) }).success).toBe(false);
  });

  it('keeps fields a later version added to the organization policy', () => {
    expect(
      foldInstancePolicy({ approvalsToMerge: 1 }, { futureField: ['x'], approvalsToMerge: 0 }),
    ).toEqual({
      futureField: ['x'],
      approvalsToMerge: 1,
    });
  });
});
