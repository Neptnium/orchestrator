import {
  formatSandboxMemory,
  GIB,
  SANDBOX_RESOURCE_TIERS,
  SANDBOX_TIER_RESOURCES,
  type SandboxComputeTier,
  type SandboxResourceBounds,
  type SandboxResourceLimits,
  type SandboxResourceTier,
} from '@app/protocol';
import { useId, useState } from 'react';
import { TextField } from '../../ui/TextField';

type TierResource = (typeof SANDBOX_TIER_RESOURCES)[number];
type Scope = 'instance' | 'organization' | 'project';
type Values = Record<SandboxResourceTier, Record<TierResource, string>>;

const TIERS: Record<SandboxResourceTier, { label: string; description: string }> = {
  default: {
    label: 'Default',
    description: 'What a new sandbox starts with.',
  },
  autoApproveMax: {
    label: 'Automatic approval maximum',
    description: 'An agent’s request up to this is granted with no human.',
  },
  approvalMax: {
    label: 'Approval maximum',
    description:
      'The most an agent can get, with the approval of the session owner or an organization admin. Above it, requests are refused.',
  },
};

const RESOURCES: Record<TierResource, { label: string; unit: string; step: string }> = {
  cpus: { label: 'CPU', unit: 'vCPU', step: '0.001' },
  memoryBytes: { label: 'Memory', unit: 'GiB', step: 'any' },
};

const SCOPE_TEXT: Record<Scope, string> = {
  instance:
    'Applies to every organization and project. Leave a field blank to use the value shown in it.',
  organization:
    'Organization values can only lower the instance values shown in the fields. Leave a field blank to inherit.',
  project:
    'Project values can only lower the organization and instance values. Leave a field blank to inherit.',
};

function fieldName(tier: SandboxResourceTier, resource: TierResource): string {
  return `${tier}.${resource}`;
}

function shown(resource: TierResource, value: number): string {
  return resource === 'cpus' ? `${String(value)} vCPU` : formatSandboxMemory(value);
}

function toInput(resource: TierResource, value: number | undefined): string {
  if (value === undefined) return '';
  // Dividing by 2^30 is exact and String() is the shortest text that parses back
  // to the same number, so a saved byte count survives an unchanged submit.
  return String(resource === 'cpus' ? value : value / GIB);
}

function fromInput(resource: TierResource, text: string): number | null | undefined {
  if (text.trim() === '') return undefined;
  const value = Number(text);
  if (!Number.isFinite(value) || value <= 0) return null;
  return resource === 'cpus' ? value : Math.round(value * GIB);
}

/**
 * Reads resource limits from the settings form, with blank fields inherited.
 * Memory and disk are entered in GiB and stored in bytes.
 * @param data - Submitted form values.
 * @returns Only explicitly supplied values.
 */
export function readResourceFields(data: FormData): SandboxResourceLimits {
  const limits: SandboxResourceLimits = {};
  for (const tier of SANDBOX_RESOURCE_TIERS) {
    const values: SandboxComputeTier = {};
    for (const resource of SANDBOX_TIER_RESOURCES) {
      const text = data.get(fieldName(tier, resource));
      const value = fromInput(resource, typeof text === 'string' ? text : '');
      if (value !== undefined) values[resource] = value ?? Number.NaN;
    }
    if (Object.keys(values).length > 0) limits[tier] = values;
  }
  const disk = data.get('diskGiB');
  if (typeof disk === 'string' && disk !== '') limits.diskBytes = Math.round(Number(disk) * GIB);
  const pids = data.get('pidsLimit');
  if (typeof pids === 'string' && pids !== '') limits.pidsLimit = Number(pids);
  return limits;
}

/**
 * What a blank field resolves to, with the server's rules
 * (`resolveSandboxTiers`): an instance automatic maximum falls back to the
 * instance default, an organization field to the instance tier, and each tier
 * is capped by the one above it and by the ceiling.
 * @param values - Current text of every tier field.
 * @param resource - Resource to resolve.
 * @param scope - Edited scope.
 * @param bounds - Installation ceiling and inherited tiers.
 * @returns The effective value of each tier for this scope.
 */
function effectiveTiers(
  values: Values,
  resource: TierResource,
  scope: Scope,
  bounds: SandboxResourceBounds,
): Record<SandboxResourceTier, number> {
  const typed = (tier: SandboxResourceTier) => {
    const value = fromInput(resource, values[tier][resource]);
    return value === null ? undefined : value;
  };
  const { inherited, ceiling } = bounds;
  const approvalMax = Math.min(
    ceiling[resource],
    typed('approvalMax') ?? inherited.approvalMax[resource],
  );
  const startingSeed = typed('default') ?? inherited.default[resource];
  const autoApproveMax = Math.min(
    approvalMax,
    typed('autoApproveMax') ??
      (scope === 'instance' ? startingSeed : inherited.autoApproveMax[resource]),
  );
  return { default: Math.min(autoApproveMax, startingSeed), autoApproveMax, approvalMax };
}

/**
 * Explains why one tier field is invalid, or returns null.
 * @param values - Current text of every tier field.
 * @param tier - Field's tier.
 * @param resource - Field's resource.
 * @param scope - Edited scope.
 * @param bounds - Installation ceiling and inherited tiers, when known.
 * @returns The inline message.
 */
function tierError(
  values: Values,
  tier: SandboxResourceTier,
  resource: TierResource,
  scope: Scope,
  bounds: SandboxResourceBounds | undefined,
): string | null {
  const value = fromInput(resource, values[tier][resource]);
  if (value === undefined) return null;
  if (value === null) return 'Enter a positive number.';
  if (bounds !== undefined) {
    const ceiling = bounds.ceiling[resource];
    if (value > ceiling) return `Above the installation ceiling of ${shown(resource, ceiling)}.`;
    const inherited = bounds.inherited[tier][resource];
    if (scope === 'organization' && value > inherited) {
      return `Above the instance value of ${shown(resource, inherited)}.`;
    }
  }
  const index = SANDBOX_RESOURCE_TIERS.indexOf(tier);
  for (const lower of SANDBOX_RESOURCE_TIERS.slice(0, index).reverse()) {
    const below = fromInput(resource, values[lower][resource]);
    if (below === undefined || below === null) continue;
    return value < below
      ? `Must be at least the ${TIERS[lower].label.toLowerCase()} (${shown(resource, below)}).`
      : null;
  }
  return null;
}

/**
 * One tier: its name and explanation, then a CPU and a memory field.
 * @param props - Tier, current field text, scope, bounds and change handler.
 * @returns A labelled group of two fields.
 */
function TierRow({
  tier,
  values,
  scope,
  bounds,
  onChange,
}: {
  tier: SandboxResourceTier;
  values: Values;
  scope: Scope;
  bounds: SandboxResourceBounds | undefined;
  onChange: (resource: TierResource, text: string) => void;
}) {
  const labelId = useId();
  const descriptionId = useId();
  return (
    <div
      role="group"
      aria-labelledby={labelId}
      aria-describedby={descriptionId}
      className="grid min-w-0 grid-cols-[minmax(0,1fr)_9rem_9rem] items-start gap-x-4 gap-y-2 border-b border-line py-3 mobile:grid-cols-2"
    >
      <div className="flex min-w-0 flex-col mobile:col-span-2">
        <span id={labelId} className="text-ui text-ink">
          {TIERS[tier].label}
        </span>
        <span id={descriptionId} className="text-secondary text-ink-3">
          {TIERS[tier].description}
        </span>
      </div>
      {SANDBOX_TIER_RESOURCES.map((resource) => {
        const error = tierError(values, tier, resource, scope, bounds);
        const inherited =
          bounds === undefined ? undefined : effectiveTiers(values, resource, scope, bounds)[tier];
        return (
          <TextField
            key={resource}
            name={fieldName(tier, resource)}
            type="number"
            inputMode="decimal"
            label={`${RESOURCES[resource].label} (${RESOURCES[resource].unit})`}
            step={RESOURCES[resource].step}
            min={0}
            value={values[tier][resource]}
            placeholder={inherited === undefined ? 'Inherit' : toInput(resource, inherited)}
            error={error}
            ref={(input) => {
              input?.setCustomValidity(error ?? '');
            }}
            onChange={(event) => {
              onChange(resource, event.target.value);
            }}
            className="mobile:[&_input]:h-10"
          />
        );
      })}
    </div>
  );
}

/**
 * Sandbox resource fields shared by the instance, organization and project
 * settings: three CPU and memory tiers with units, the installation ceiling
 * and inline validation, then the disk and process caps. Invalid fields carry
 * a custom validity, so the browser blocks the form until they are fixed.
 * @param props - Persisted limits, the edited scope and, for policies, the bounds.
 * @returns The resource inputs.
 */
export function PolicyResourceFields({
  limits,
  scope = 'project',
  bounds,
}: {
  limits?: SandboxResourceLimits;
  scope?: Scope;
  bounds?: SandboxResourceBounds;
}) {
  const [values, setValues] = useState<Values>(() => {
    const initial = {} as Values;
    for (const tier of SANDBOX_RESOURCE_TIERS) {
      initial[tier] = {
        cpus: toInput('cpus', limits?.[tier]?.cpus),
        memoryBytes: toInput('memoryBytes', limits?.[tier]?.memoryBytes),
      };
    }
    return initial;
  });
  return (
    <div className="flex w-full flex-col gap-3">
      <p className="m-0 text-secondary text-ink-3">{SCOPE_TEXT[scope]}</p>
      {bounds !== undefined && (
        <p className="m-0 text-secondary text-ink-2">
          Installation ceiling:{' '}
          <span className="font-medium text-ink">
            {shown('cpus', bounds.ceiling.cpus)} ·{' '}
            {shown('memoryBytes', bounds.ceiling.memoryBytes)}
          </span>
          <span className="text-ink-3"> (set by the server operator, read-only)</span>
        </p>
      )}
      <div className="flex w-full flex-col">
        {SANDBOX_RESOURCE_TIERS.map((tier) => (
          <TierRow
            key={tier}
            tier={tier}
            values={values}
            scope={scope}
            bounds={bounds}
            onChange={(resource, text) => {
              setValues((current) => ({
                ...current,
                [tier]: { ...current[tier], [resource]: text },
              }));
            }}
          />
        ))}
      </div>
      <div className="grid grid-cols-2 gap-3">
        <TextField
          name="diskGiB"
          type="number"
          inputMode="decimal"
          label="Disk (GiB)"
          step="any"
          min={0}
          defaultValue={toInput('memoryBytes', limits?.diskBytes)}
          placeholder="Inherit"
          hint="Fixed for the sandbox’s life."
          className="mobile:[&_input]:h-10"
        />
        <TextField
          name="pidsLimit"
          type="number"
          label="Processes (PIDs)"
          step={1}
          min={1}
          defaultValue={limits?.pidsLimit}
          placeholder="Inherit"
          hint="Fixed for the sandbox’s life."
          className="mobile:[&_input]:h-10"
        />
      </div>
    </div>
  );
}
