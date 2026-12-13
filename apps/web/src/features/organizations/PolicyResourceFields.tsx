import type { SandboxResourceLimits } from '@app/protocol';
import { TextField } from '../../ui/TextField';

const RESOURCE_FIELDS = [
  { key: 'cpus', label: 'CPU ceiling (cores)', step: 0.001 },
  { key: 'memoryBytes', label: 'Memory ceiling (bytes)', step: 1 },
  { key: 'diskBytes', label: 'Disk (bytes)', step: 1 },
  { key: 'pidsLimit', label: 'Processes (PIDs)', step: 1 },
] as const;

/**
 * Reads resource limits from the settings form, with blank fields inherited.
 * @param data - Submitted form values.
 * @returns Only explicitly supplied values.
 */
export function readResourceFields(data: FormData): SandboxResourceLimits {
  return Object.fromEntries(
    RESOURCE_FIELDS.flatMap(({ key }) => {
      const value = data.get(key);
      return value === null || value === '' ? [] : [[key, Number(value)]];
    }),
  );
}

/**
 * Numeric resource fields shared by organization, instance and project settings.
 * @param props - Persisted limits to display.
 * @returns The resource inputs.
 */
export function PolicyResourceFields({ limits }: { limits?: SandboxResourceLimits }) {
  return (
    <div className="grid grid-cols-2 gap-3">
      <p className="col-span-2 m-0 text-secondary text-ink-3">
        Organization CPU and memory caps apply to every live request. Project ceilings determine
        when owner approval is required.
      </p>
      {RESOURCE_FIELDS.map(({ key, label, step }) => (
        <TextField
          key={key}
          name={key}
          type="number"
          label={label}
          step={step}
          min={step}
          defaultValue={limits?.[key]}
          placeholder="Inherit"
        />
      ))}
    </div>
  );
}
