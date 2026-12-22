import {
  formatSandboxMemory,
  GIB,
  type SandboxComputeLimits,
  type SandboxSettingOrigin,
} from '@app/protocol';

/** A resource of the size tiers: CPU cores or memory in bytes. */
export type SizeResource = keyof SandboxComputeLimits;

/**
 * Shows an amount of a resource as people read it.
 * @param resource - CPU or memory.
 * @param value - Cores, or bytes.
 * @returns "4 vCPU" or "4 GiB".
 */
export function shownAmount(resource: SizeResource, value: number): string {
  return resource === 'cpus' ? `${String(value)} vCPU` : formatSandboxMemory(value);
}

/**
 * Shows a size as people read it.
 * @param limits - CPU and memory.
 * @returns "8 vCPU, 16 GiB".
 */
export function shownSize(limits: SandboxComputeLimits): string {
  return `${shownAmount('cpus', limits.cpus)}, ${shownAmount('memoryBytes', limits.memoryBytes)}`;
}

/**
 * Gives the text a field holds for an amount: cores, or GiB for memory.
 * @param resource - CPU or memory.
 * @param value - Cores or bytes; undefined for an empty field.
 * @returns The text.
 */
export function toFieldText(resource: SizeResource, value: number | undefined): string {
  if (value === undefined) return '';
  // Dividing by 2^30 is exact and String() is the shortest text that parses
  // back to the same number, so an unchanged save keeps the byte count.
  return String(resource === 'cpus' ? value : value / GIB);
}

/**
 * Reads an amount from a field's text: cores, or GiB for memory.
 * @param resource - CPU or memory.
 * @param text - The field's text.
 * @returns Cores or bytes; undefined when empty; null when not a positive number.
 */
export function fromFieldText(resource: SizeResource, text: string): number | null | undefined {
  if (text.trim() === '') return undefined;
  const value = Number(text);
  if (!Number.isFinite(value) || value <= 0) return null;
  return resource === 'cpus' ? value : Math.round(value * GIB);
}

/** How a typed size compares with the server limit. */
export type CeilingCheck =
  { kind: 'above'; message: string } | { kind: 'at'; message: string } | null;

/**
 * Explains a typed amount against the largest sandbox the server allows.
 * A value equal to the limit is accepted, and says so: the case that led to
 * this page, where 4 vCPU under a 4 vCPU limit used to be refused.
 * @param resource - CPU or memory.
 * @param value - The typed amount, cores or bytes.
 * @param ceiling - The server limit.
 * @returns Above the limit (refused), at the limit (accepted), or null.
 */
export function checkCeiling(
  resource: SizeResource,
  value: number | null | undefined,
  ceiling: SandboxComputeLimits,
): CeilingCheck {
  if (value === null || value === undefined) return null;
  const limit = ceiling[resource];
  if (value > limit) {
    return { kind: 'above', message: `The server allows ${shownAmount(resource, limit)} at most.` };
  }
  if (value === limit) {
    return {
      kind: 'at',
      message: `Equal to the server limit (${shownAmount(resource, limit)}): accepted.`,
    };
  }
  return null;
}

/**
 * Says where a server setting's value comes from.
 * @param origin - The origin the server reports.
 * @param variable - The environment variable the setting replaced, or null when it had none.
 * @returns A short sentence.
 */
export function originText(origin: SandboxSettingOrigin, variable: string | null): string {
  switch (origin) {
    case 'default':
      return 'Default value.';
    case 'imported':
      // A setting without a variable was moved by a migration: the limits
      // running at once came from the budgets and the policy.
      return variable === null
        ? 'Set from the budgets and the policy when the server was upgraded: check it.'
        : `Imported from ${variable} when the server was upgraded.`;
    case 'environment':
      return `From ${variable ?? 'the environment'}.`;
    case 'user':
      return 'Set on this page.';
  }
}

/** The amounts typed in the tier fields, undefined where a field is empty. */
export type TierDraft = Record<
  'default' | 'autoApproveMax' | 'approvalMax',
  Record<SizeResource, number | undefined>
>;

/**
 * Gives what each tier field inherits when left empty, given the other
 * fields as typed: the server's rule (`resolveSandboxTiers`). An empty
 * default is the server's starting size; an empty automatic maximum is the
 * larger of the default and that starting size; an empty approval maximum
 * is the server limit. Each is capped by the tier above it.
 * @param draft - The amounts typed in the fields.
 * @param start - The server's starting size (a policy without values).
 * @param ceiling - The server limit.
 * @returns Per tier and resource, the amount an empty field gets.
 */
export function inheritedTiers(
  draft: TierDraft,
  start: SandboxComputeLimits,
  ceiling: SandboxComputeLimits,
): Record<keyof TierDraft, SandboxComputeLimits> {
  const tier = (pick: (resource: SizeResource) => number): SandboxComputeLimits => ({
    cpus: pick('cpus'),
    memoryBytes: pick('memoryBytes'),
  });
  const approval = (resource: SizeResource) =>
    Math.min(draft.approvalMax[resource] ?? ceiling[resource], ceiling[resource]);
  const automatic = (resource: SizeResource) =>
    Math.min(
      Math.max(draft.default[resource] ?? start[resource], start[resource]),
      approval(resource),
    );
  return {
    default: tier((resource) =>
      Math.min(
        start[resource],
        draft.autoApproveMax[resource] ?? automatic(resource),
        approval(resource),
      ),
    ),
    autoApproveMax: tier(automatic),
    approvalMax: tier((resource) => ceiling[resource]),
  };
}

const TIER_ORDER = ['default', 'autoApproveMax', 'approvalMax'] as const;

/** How a tier is named in a message about the one above it. */
const TIER_NAMES: Record<keyof TierDraft, string> = {
  default: 'the starting size',
  autoApproveMax: 'the automatic maximum',
  approvalMax: 'the approval maximum',
};

/**
 * Checks a typed tier against the nearest lower tier that is typed too, as
 * the server does before it saves: a new sandbox's size is at most what an
 * agent gets without asking, which is at most what it gets with approval.
 * @param draft - The amounts typed in the tier fields.
 * @param tier - The tier of the field.
 * @param resource - CPU or memory.
 * @returns The message under the field, or null when the order holds.
 */
export function tierOrderError(
  draft: TierDraft,
  tier: keyof TierDraft,
  resource: SizeResource,
): string | null {
  const value = draft[tier][resource];
  if (value === undefined) return null;
  for (const lower of TIER_ORDER.slice(0, TIER_ORDER.indexOf(tier)).reverse()) {
    const below = draft[lower][resource];
    if (below === undefined) continue;
    return value < below
      ? `Must be at least ${TIER_NAMES[lower]} (${shownAmount(resource, below)}).`
      : null;
  }
  return null;
}
