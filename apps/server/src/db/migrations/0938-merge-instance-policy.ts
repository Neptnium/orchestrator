import {
  type EgressRule,
  EgressRuleTextSchema,
  approvalModeRank,
  parseEgressRule,
} from '@app/protocol';
import { sql } from 'kysely';
import type { Db } from '../database.js';

/**
 * A policy as stored in `organizations.policy` or
 * `instance_policy_defaults.policy`, read as loose JSON.
 *
 * @remarks
 * The migration does not parse with the protocol's policy schema: that
 * schema changes with the product, and this migration must keep folding the
 * policies of an old database whatever a later build accepts. Fields it does
 * not know are kept from the organization as they are.
 */
export type StoredPolicy = Record<string, unknown>;

/**
 * Most extra-host rules a policy holds: the limit of the policy schema when
 * this migration was written. A server of the previous version, which may
 * still run during a rolling update, refuses to read a longer list.
 */
const MAX_HOST_RULES = 100;

type Tier = { cpus?: number; memoryBytes?: number };
const TIER_RESOURCES = ['cpus', 'memoryBytes'] as const;

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function list(value: unknown): unknown[] | undefined {
  return Array.isArray(value) ? (value as unknown[]) : undefined;
}

function amount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function flag(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

function lowest(...values: (number | undefined)[]): number | undefined {
  const set = values.filter((value) => value !== undefined);
  return set.length === 0 ? undefined : Math.min(...set);
}

function highest(...values: (number | undefined)[]): number | undefined {
  const set = values.filter((value) => value !== undefined);
  return set.length === 0 ? undefined : Math.max(...set);
}

/* The entries both allowlists hold; an allowlist only one layer has applies alone. */
function common(instance: unknown, organization: unknown): unknown[] | undefined {
  const upper = list(instance);
  const lower = list(organization);
  if (upper === undefined || lower === undefined) return lower ?? upper;
  const allowed = new Set(upper.map((entry) => JSON.stringify(entry)));
  return lower.filter((entry) => allowed.has(JSON.stringify(entry)));
}

/* A switch that restricts when it has the value `when`: either layer setting it wins. */
function either(instance: unknown, organization: unknown, when: boolean): boolean | undefined {
  const upper = flag(instance);
  const lower = flag(organization);
  return upper === when || lower === when ? when : (lower ?? upper);
}

/*
 * Model allowlists. A layer that has one refuses every model it does not
 * list, and every driver it does not name: with two layers, only the drivers
 * both name keep models, those both list.
 */
function commonModels(instance: unknown, organization: unknown): unknown {
  const upper = record(instance);
  const lower = record(organization);
  if (upper === undefined || lower === undefined) return lower ?? upper;
  return Object.fromEntries(
    Object.keys(lower)
      .filter((driver) => list(upper[driver]) !== undefined && list(lower[driver]) !== undefined)
      .map((driver) => [driver, common(upper[driver], lower[driver])]),
  );
}

function stricterApprovalMode(instance: unknown, organization: unknown): unknown {
  if (typeof instance !== 'string' || typeof organization !== 'string') {
    return organization ?? instance;
  }
  const rank = (mode: string) => approvalModeRank(mode as Parameters<typeof approvalModeRank>[0]);
  return rank(instance) < rank(organization) ? instance : organization;
}

function coversHost(upper: EgressRule, lower: EgressRule): boolean {
  if (!upper.wildcard) return !lower.wildcard && upper.host === lower.host;
  return lower.host.endsWith(`.${upper.host}`) || (lower.wildcard && upper.host === lower.host);
}

function covers(upper: EgressRule, lower: EgressRule): boolean {
  const ports =
    upper.port === lower.port || (upper.port === null && (lower.port === 80 || lower.port === 443));
  return ports && coversHost(upper, lower);
}

function ruleText(rule: EgressRule): string {
  const host = rule.port !== null && rule.host.includes(':') ? `[${rule.host}]` : rule.host;
  return `${rule.wildcard ? '*.' : ''}${host}${rule.port === null ? '' : `:${String(rule.port)}`}`;
}

/*
 * The rule that allows exactly what two rules both allow, or null when they
 * share nothing: the narrower host of the two, on the ports both cover (a
 * rule without a port covers 80 and 443).
 */
function sharedRule(a: EgressRule, b: EgressRule): EgressRule | null {
  const host = coversHost(a, b) ? b : coversHost(b, a) ? a : null;
  if (host === null) return null;
  let port: number | null;
  if (a.port === b.port) port = a.port;
  else if (a.port === null && (b.port === 80 || b.port === 443)) port = b.port;
  else if (b.port === null && (a.port === 80 || a.port === 443)) port = a.port;
  else return null;
  return { host: host.host, wildcard: host.wildcard, port };
}

/*
 * Extra-host allowlists. A project's host must be allowed by each layer that
 * has a list, so the folded list holds what a rule of one and a rule of the
 * other both allow.
 *
 * @remarks
 * A rule keeps the text the administrator wrote when the shared rule is one
 * of the two. A shared rule that takes its host from one and its port from
 * the other is written anew; in the one case where that text is longer than
 * a rule may be (a host of about 250 characters), the rule is left out,
 * which only narrows the list.
 */
function commonHosts(instance: unknown, organization: unknown): unknown[] | undefined {
  const upper = list(instance);
  const lower = list(organization);
  if (upper === undefined || lower === undefined) return lower ?? upper;
  const parsed = (entries: unknown[]) =>
    entries.flatMap((text) => {
      const rule = typeof text === 'string' ? parseEgressRule(text) : null;
      return rule === null ? [] : [{ text: text as string, rule }];
    });
  const shared: { text: string; rule: EgressRule }[] = [];
  for (const a of parsed(upper)) {
    for (const b of parsed(lower)) {
      const rule = sharedRule(a.rule, b.rule);
      if (rule === null) continue;
      const same = (other: EgressRule) => covers(other, rule) && covers(rule, other);
      const text = same(b.rule) ? b.text : same(a.rule) ? a.text : ruleText(rule);
      if (EgressRuleTextSchema.safeParse(text).success) shared.push({ text, rule });
    }
  }
  // Keep each rule once, and not a rule another one already covers.
  return shared
    .filter(
      (entry, index) =>
        !shared.some(
          (other, position) =>
            position !== index &&
            covers(other.rule, entry.rule) &&
            (!covers(entry.rule, other.rule) || position < index),
        ),
    )
    .map(({ text }) => text);
}

/*
 * Sandbox resource limits.
 *
 * @remarks
 * Before the fold the instance set each tier and the organization could
 * only lower it; an unset instance default was the installation's starting
 * value and an unset automatic maximum was the instance default. After it
 * the organization holds the tiers. The folded values are chosen so that
 * every tier resolves to what it resolved to before, for any installation
 * value: where the instance default stood in for an unset automatic
 * maximum, that maximum is written out. Each tier is then capped by the one
 * above, as the resolver does, so the stored values stay in order.
 */
function foldResources(instance: unknown, organization: unknown): unknown {
  const upper = record(instance);
  const lower = record(organization);
  if (upper === undefined || lower === undefined) {
    return upper === undefined ? lower : foldResources(upper, {});
  }
  const tier = (limits: Record<string, unknown>, name: string, resource: string) =>
    amount(record(limits[name])?.[resource]);
  const folded: Record<string, Tier> = { default: {}, autoApproveMax: {}, approvalMax: {} };
  for (const resource of TIER_RESOURCES) {
    const approval = lowest(
      tier(upper, 'approvalMax', resource),
      tier(lower, 'approvalMax', resource),
    );
    const instanceDefault = tier(upper, 'default', resource);
    const automatic = lowest(
      tier(upper, 'autoApproveMax', resource) ?? instanceDefault,
      tier(lower, 'autoApproveMax', resource),
      approval,
    );
    const starting = lowest(instanceDefault, tier(lower, 'default', resource));
    const values = {
      default: starting === undefined ? undefined : lowest(starting, automatic, approval),
      autoApproveMax:
        tier(upper, 'autoApproveMax', resource) === undefined &&
        instanceDefault === undefined &&
        tier(lower, 'autoApproveMax', resource) === undefined
          ? undefined
          : automatic,
      approvalMax: approval,
    };
    for (const [name, value] of Object.entries(values)) {
      const target = folded[name];
      if (value !== undefined && target !== undefined) target[resource] = value;
    }
  }
  const { default: _default, autoApproveMax: _auto, approvalMax: _approval, ...rest } = lower;
  return {
    ...rest,
    ...Object.fromEntries(
      Object.entries(folded).filter(([, values]) => Object.keys(values).length > 0),
    ),
    ...defined({
      diskBytes: lowest(amount(upper.diskBytes), amount(lower.diskBytes)),
      pidsLimit: lowest(amount(upper.pidsLimit), amount(lower.pidsLimit)),
    }),
  };
}

function foldConcurrency(instance: unknown, organization: unknown): unknown {
  const upper = record(instance);
  const lower = record(organization);
  if (upper === undefined || lower === undefined) return lower ?? upper;
  return defined({
    perUser: lowest(amount(upper.perUser), amount(lower.perUser)),
    perProject: lowest(amount(upper.perProject), amount(lower.perProject)),
  });
}

function defined(values: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined));
}

/**
 * Folds the instance policy defaults into an organization's policy: for
 * each field, the stricter of the two values.
 *
 * @remarks
 * - an allowlist both layers have keeps the entries both hold; one only a
 *   single layer has is kept as it is;
 * - a requirement (restricted egress, hardened sandboxes, review before
 *   merging) holds when either layer has it, and a permission (Dockerfile
 *   builds, anonymous artifact links) is refused when either refuses it;
 * - a cap keeps the lower number (sandbox tiers and limits, sandboxes at
 *   once), the approval mode the lower one, and the approvals to merge the
 *   higher number, since the largest wins there;
 * - the team approvals, which only an organization has, stay.
 *
 * The result gives every check the outcome the two layers gave together.
 * @param instance - The instance policy defaults.
 * @param organization - The organization's own policy.
 * @returns The organization's policy with the instance defaults folded in.
 */
export function foldInstancePolicy(
  instance: StoredPolicy,
  organization: StoredPolicy,
): StoredPolicy {
  return defined({
    ...organization,
    allowedAgentExecutionModes: common(
      instance.allowedAgentExecutionModes,
      organization.allowedAgentExecutionModes,
    ),
    allowedAgents: common(instance.allowedAgents, organization.allowedAgents),
    allowedModels: commonModels(instance.allowedModels, organization.allowedModels),
    maxApprovalMode: stricterApprovalMode(instance.maxApprovalMode, organization.maxApprovalMode),
    requireRestrictedEgress: either(
      instance.requireRestrictedEgress,
      organization.requireRestrictedEgress,
      true,
    ),
    requireHardenedSandbox: either(
      instance.requireHardenedSandbox,
      organization.requireHardenedSandbox,
      true,
    ),
    allowedExtraHosts: commonHosts(instance.allowedExtraHosts, organization.allowedExtraHosts),
    sandboxResources: foldResources(instance.sandboxResources, organization.sandboxResources),
    sandboxConcurrency: foldConcurrency(
      instance.sandboxConcurrency,
      organization.sandboxConcurrency,
    ),
    allowedImageRegistries: common(
      instance.allowedImageRegistries,
      organization.allowedImageRegistries,
    ),
    allowDockerfileBuilds: either(
      instance.allowDockerfileBuilds,
      organization.allowDockerfileBuilds,
      false,
    ),
    requirePullRequestReview: either(
      instance.requirePullRequestReview,
      organization.requirePullRequestReview,
      true,
    ),
    allowedMcpServers: common(instance.allowedMcpServers, organization.allowedMcpServers),
    allowAnonymousArtifactLinks: either(
      instance.allowAnonymousArtifactLinks,
      organization.allowAnonymousArtifactLinks,
      false,
    ),
    approvalsToMerge: highest(
      amount(instance.approvalsToMerge),
      amount(organization.approvalsToMerge),
    ),
  });
}

/**
 * Makes the organization's policy the only policy layer: the instance
 * policy defaults are folded into it ({@link foldInstancePolicy}).
 *
 * @remarks
 * `instance_policy_defaults` is left as it is, and no longer read or written
 * by this version. A server of the previous version that still runs during
 * a rolling update applies it on top of the folded policy, which changes
 * nothing: the fold already holds the stricter value of each field. (A new
 * process of the previous version does not start once this migration has
 * committed: going back means restoring a backup.) The table goes in a later
 * release.
 *
 * What two extra-host allowlists both allow can take more rules than either
 * list (a wildcard of one covering many hosts of the other). A folded list
 * that would not fit a policy is not written: the previous version could
 * not read it. The migration stops and says what to do.
 * @param db - Database in the migration transaction.
 * @throws Error when the folded extra-host allowlist exceeds what a policy holds.
 */
export async function up(db: Db): Promise<void> {
  const { rows: defaults } = await sql<{ policy: unknown }>`
    select policy from instance_policy_defaults
  `.execute(db);
  const instance = record(defaults[0]?.policy);
  if (instance === undefined || Object.keys(instance).length === 0) return;
  const { rows: organizations } = await sql<{ id: string; policy: unknown }>`
    select id, policy from organizations for update
  `.execute(db);
  for (const { id, policy } of organizations) {
    const folded = foldInstancePolicy(instance, record(policy) ?? {});
    const hosts = list(folded.allowedExtraHosts)?.length ?? 0;
    if (hosts > MAX_HOST_RULES) {
      throw new Error(
        `The instance and organization extra-host allowlists share ${String(hosts)} rules, and a policy holds ${String(MAX_HOST_RULES)}. ` +
          'Start the previous version, shorten one of the two lists in Settings, then upgrade again.',
      );
    }
    await sql`
      update organizations set policy = ${JSON.stringify(folded)}::jsonb where id = ${id}
    `.execute(db);
  }
}
