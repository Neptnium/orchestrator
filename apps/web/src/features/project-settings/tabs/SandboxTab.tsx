import {
  AgentExecutionModeSchema,
  formatSandboxMemory,
  GIB,
  ProjectSettingsPatchSchema,
  SANDBOX_RESOURCE_TIERS,
  SANDBOX_TIER_RESOURCES,
  SandboxIdleMinutesSchema,
  type Project,
  type SandboxResourceLimits,
  type SandboxResourceTier,
} from '@app/protocol';
import { useQuery } from '@tanstack/react-query';
import { useId, useState, type ReactNode } from 'react';
import { errorMessage } from '../../../lib/http';
import { Button } from '../../../ui/Button';
import { InheritedField, type InheritedSource } from '../../../ui/InheritedField';
import { Select } from '../../../ui/Select';
import { TextField } from '../../../ui/TextField';
import { Toggle } from '../../../ui/Toggle';
import { InlineEditor, PencilButton, SavingIndicator, SettingRow, useRowEditor } from '../controls';
import {
  inheritedSandboxSize,
  SERVER_DEFAULT,
  useOrganizationPoliciesLink,
  type InheritedSandboxSize,
  type TierResource,
} from '../inherited';
import { FieldMessage, SectionTitle, TabScroll } from '../layout';
import { useProjectPatch } from '../project-patch';
import { organizationPolicyQuery } from '../queries';
import { useUnsavedChanges } from '../unsaved-changes';
import { schemaError } from '../validation';
import { SandboxImageSection } from './SandboxImageSection';
import { ScriptsTab } from './ScriptsTab';

/*
 * The Sandbox tab (ST9): everything about the machine a session runs in,
 * gathered from General and Scripts. Image, size, idle stop, extra hosts,
 * the shared orchestrator sandbox, where agents run, then the setup and
 * cleanup scripts. Fields a project may leave empty say what they inherit
 * (`InheritedField`): the size comes from the organization's policy, the
 * idle timeout, the image and where agents run from the server.
 */

/** Props of a Sandbox row. */
interface RowProps {
  /** The project. */
  project: Project;
}

/**
 * "Agent execution": in the sandbox, or on the agent host; empty follows
 * the server.
 *
 * @param props - The project.
 * @returns The row.
 */
function AgentExecutionRow({ project }: RowProps) {
  const patch = useProjectPatch(project.id);
  const mode = project.settings.agentExecutionMode;
  const inheritedId = useId();
  return (
    <SettingRow
      label="Agent execution"
      description="Where the agent process runs."
      message={
        <div className="flex flex-col gap-1">
          <InheritedField
            id={inheritedId}
            source={SERVER_DEFAULT}
            overridden={mode !== undefined}
            resetting={patch.isPending}
            resetLabel="Reset agent execution to inherited"
            onReset={() => {
              patch.mutate({ settings: { agentExecutionMode: null } });
            }}
          />
          {mode === 'agent_host' && (
            <FieldMessage tone="note">
              Experimental, not verified against the real agent.
            </FieldMessage>
          )}
          {patch.isError && <FieldMessage>{errorMessage(patch.error)}</FieldMessage>}
        </div>
      }
    >
      <Select
        aria-label="Agent execution"
        aria-describedby={inheritedId}
        value={mode ?? ''}
        disabled={patch.isPending}
        onChange={(event) => {
          const value = event.currentTarget.value;
          patch.mutate({
            settings: {
              agentExecutionMode: value === '' ? null : AgentExecutionModeSchema.parse(value),
            },
          });
        }}
      >
        <option value="">Server default</option>
        <option value="in_sandbox">In sandbox</option>
        <option value="agent_host">Agent host (experimental)</option>
      </Select>
    </SettingRow>
  );
}

/**
 * "Stop idle sandboxes": the project's override of the server's idle
 * timeout, in minutes (0 turns it off).
 *
 * @param props - The project.
 * @returns The row.
 */
function IdleStopRow({ project }: RowProps) {
  const patch = useProjectPatch(project.id);
  const { editing, setEditing, pencil } = useRowEditor();
  const minutes = project.settings.sandboxIdleStopMinutes;
  const saved = minutes === null ? '' : String(minutes);
  const save = (value: string): void => {
    setEditing(null);
    patch.mutate(
      { settings: { sandboxIdleStopMinutes: value.trim() === '' ? null : Number(value) } },
      {
        onError: (error) => {
          setEditing({ draft: value, error: errorMessage(error) });
        },
      },
    );
  };

  return (
    <SettingRow
      label="Stop idle sandboxes"
      message={
        editing === null ? (
          <InheritedField
            source={SERVER_DEFAULT}
            overridden={minutes !== null}
            resetting={patch.isPending}
            resetLabel="Reset idle stop to inherited"
            onReset={() => {
              save('');
            }}
          />
        ) : undefined
      }
    >
      {editing === null ? (
        <span className="inline-flex items-center gap-1 text-ink-2">
          {minutes === null ? 'Server default' : minutes === 0 ? 'Off' : `After ${saved} min`}
          <SavingIndicator pending={patch.isPending} />
          <PencilButton
            ref={pencil}
            label="Edit sandbox idle timeout"
            onClick={() => {
              setEditing('open');
            }}
          />
        </span>
      ) : (
        <InlineEditor
          label="Idle timeout in minutes"
          unsavedKey="sandbox.idleStop"
          unsavedLabel="the sandbox idle timeout"
          saved={saved}
          initial={editing === 'open' ? saved : editing.draft}
          initialError={editing === 'open' ? null : editing.error}
          placeholder="Blank uses the server default, 0 turns off"
          validate={(value) =>
            value.trim() === ''
              ? null
              : schemaError(SandboxIdleMinutesSchema, Number(value), 'minutes between 0 and 525600')
          }
          onSubmit={save}
          onCancel={() => {
            setEditing(null);
          }}
        />
      )}
    </SettingRow>
  );
}

/**
 * "Share the orchestrator sandbox": workers started by the project's
 * orchestrator use its sandbox.
 *
 * @param props - The project.
 * @returns The row.
 */
function ShareOrchestratorSandboxRow({ project }: RowProps) {
  const patch = useProjectPatch(project.id);
  const labelId = useId();
  return (
    <SettingRow
      label="Share the orchestrator sandbox"
      labelId={labelId}
      description="Workers started by this project's orchestrator use its sandbox and Git object store."
      message={patch.isError ? <FieldMessage>{errorMessage(patch.error)}</FieldMessage> : undefined}
    >
      <Toggle
        checked={project.settings.shareOrchestratorSandbox}
        aria-labelledby={labelId}
        disabled={patch.isPending}
        onCheckedChange={(shareOrchestratorSandbox) => {
          patch.mutate({ settings: { shareOrchestratorSandbox } });
        }}
      />
    </SettingRow>
  );
}

/**
 * "Extra egress hosts": hosts a restricted sandbox of this project may
 * reach beyond the defaults, comma separated.
 *
 * @param props - The project.
 * @returns The form.
 */
function ExtraHostsForm({ project }: RowProps) {
  const patch = useProjectPatch(project.id);
  const saved = project.settings.egress.allowedHosts.join(', ');
  const [draft, setDraft] = useState(saved);
  const [error, setError] = useState<string | null>(null);
  const changed = draft !== saved;
  useUnsavedChanges('sandbox.hosts', 'the extra egress hosts', changed);
  return (
    <form
      noValidate
      className="flex flex-col items-start gap-2 border-b border-line py-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (!changed) return;
        const allowedHosts = draft
          .split(',')
          .map((host) => host.trim())
          .filter(Boolean);
        const result = ProjectSettingsPatchSchema.safeParse({ egress: { allowedHosts } });
        if (!result.success) {
          setError(result.error.issues[0]?.message ?? 'Check the hosts.');
          return;
        }
        setError(null);
        patch.mutate({ settings: result.data });
      }}
    >
      <TextField
        name="hosts"
        label="Extra egress hosts"
        hint="Hosts a restricted sandbox may reach, separated with commas."
        value={draft}
        disabled={patch.isPending}
        placeholder="Separate host rules with commas"
        autoComplete="off"
        spellCheck={false}
        error={error ?? (patch.isError ? errorMessage(patch.error) : null)}
        onChange={(event) => {
          setDraft(event.target.value);
          setError(null);
        }}
        className="w-[min(560px,100%)] mobile:[&_input]:h-10"
      />
      {changed && (
        <Button type="submit" variant="primary" disabled={patch.isPending}>
          Save extra hosts
        </Button>
      )}
    </form>
  );
}

/** Plain names of the size tiers (the report's "Sandbox › Size" card). */
const TIER_TEXT: Readonly<Record<SandboxResourceTier, string>> = {
  default: 'A new sandbox starts with',
  autoApproveMax: 'An agent may grow it without asking, up to',
  approvalMax: "With a person's approval, up to",
};

/** Text of every size field, keyed `<tier>.<resource>`, `diskGiB` and `pidsLimit`. */
type SizeValues = Record<string, string>;

/**
 * The form key of a tier field.
 *
 * @param tier - The tier.
 * @param resource - CPU or memory.
 * @returns The key.
 */
function tierKey(tier: SandboxResourceTier, resource: TierResource): string {
  return `${tier}.${resource}`;
}

/**
 * A stored amount as the field shows it: vCPU as is, bytes in GiB.
 *
 * @param bytes - True for a byte count.
 * @param value - The amount, or undefined.
 * @returns The text, empty for undefined.
 */
function toText(bytes: boolean, value: number | undefined): string {
  if (value === undefined) return '';
  // Dividing by 2^30 is exact and String() is the shortest text that parses
  // back to the same number, so an unchanged value saves unchanged.
  return String(bytes ? value / GIB : value);
}

/**
 * The fields' text for stored limits.
 *
 * @param limits - The project's limits, or undefined.
 * @returns The text of every field.
 */
function sizeValues(limits: SandboxResourceLimits | undefined): SizeValues {
  const values: SizeValues = {};
  for (const tier of SANDBOX_RESOURCE_TIERS) {
    for (const resource of SANDBOX_TIER_RESOURCES) {
      values[tierKey(tier, resource)] = toText(
        resource === 'memoryBytes',
        limits?.[tier]?.[resource],
      );
    }
  }
  values.diskGiB = toText(true, limits?.diskBytes);
  values.pidsLimit = toText(false, limits?.pidsLimit);
  return values;
}

/**
 * Reads a field: empty inherits, anything else is a number (NaN when not
 * one, which the schema refuses).
 *
 * @param text - The field's text.
 * @param bytes - True for an amount entered in GiB and stored in bytes.
 * @returns The stored amount, or undefined for an empty field.
 */
function fromText(text: string | undefined, bytes: boolean): number | undefined {
  if (text === undefined || text.trim() === '') return undefined;
  const value = Number(text);
  return bytes ? Math.round(value * GIB) : value;
}

/**
 * The limits the fields describe, with empty fields left out.
 *
 * @param values - The fields' text.
 * @returns The limits.
 */
function readSize(values: SizeValues): SandboxResourceLimits {
  const limits: SandboxResourceLimits = {};
  for (const tier of SANDBOX_RESOURCE_TIERS) {
    const entry: Partial<Record<TierResource, number>> = {};
    for (const resource of SANDBOX_TIER_RESOURCES) {
      const value = fromText(values[tierKey(tier, resource)], resource === 'memoryBytes');
      if (value !== undefined) entry[resource] = value;
    }
    if (Object.keys(entry).length > 0) limits[tier] = entry;
  }
  const diskBytes = fromText(values.diskGiB, true);
  if (diskBytes !== undefined) limits.diskBytes = diskBytes;
  const pidsLimit = fromText(values.pidsLimit, false);
  if (pidsLimit !== undefined) limits.pidsLimit = pidsLimit;
  return limits;
}

/** Props of {@link SizeField}. */
interface SizeFieldProps {
  /** Form key of the field. */
  name: string;
  /** Visible label. */
  label: string;
  /** Accessible name of its reset action. */
  resetLabel: string;
  /** The field's text. */
  value: string;
  /** The inherited amount as shown, if known. */
  inherited: string | undefined;
  /** The inherited amount as the field would hold it, for the placeholder. */
  placeholder: string | undefined;
  /** Disables the field (a save runs). */
  disabled: boolean;
  /** Decimal (vCPU, GiB) or whole (processes) numbers. */
  step: string;
  /** Changes the text. */
  onChange: (text: string) => void;
}

/**
 * One size field: empty, it shows the organization's value as its
 * placeholder and under it; set, "Reset to inherited" empties it (saved with
 * the form).
 *
 * @param props - Field name, label, text, inherited value and handler.
 * @returns The field.
 */
function SizeField({
  name,
  label,
  resetLabel,
  value,
  inherited,
  placeholder,
  disabled,
  step,
  onChange,
}: SizeFieldProps) {
  const id = useId();
  const source: InheritedSource = {
    label: 'Organization default',
    ...(inherited === undefined ? {} : { value: inherited }),
  };
  return (
    <InheritedField
      id={`${id}-inherited`}
      source={source}
      overridden={value.trim() !== ''}
      resetLabel={resetLabel}
      resetting={disabled}
      onReset={() => {
        onChange('');
      }}
    >
      <TextField
        id={id}
        name={name}
        type="number"
        inputMode="decimal"
        label={label}
        step={step}
        min={0}
        value={value}
        disabled={disabled}
        placeholder={placeholder ?? 'Inherit'}
        aria-describedby={`${id}-inherited`}
        onChange={(event) => {
          onChange(event.target.value);
        }}
        className="mobile:[&_input]:h-10"
      />
    </InheritedField>
  );
}

/** Props of {@link SizeForm}. */
interface SizeFormProps {
  /** The fields' text: the draft, else the saved limits. */
  values: SizeValues;
  /** Whether the fields differ from the saved limits. */
  changed: boolean;
  /** What the project inherits. */
  inherited: InheritedSandboxSize;
  /** A save runs. */
  pending: boolean;
  /** Changes one field's text. */
  onChange: (key: string, text: string) => void;
  /** Saves the limits the fields describe, or reports why it cannot. */
  onSave: (limits: SandboxResourceLimits) => void;
  /** Reports a field the browser could not read as a number. */
  onInvalid: (message: string) => void;
}

/**
 * The size fields and their save button. Controlled by
 * {@link SandboxSizeSection}, which outlives the optimistic update of a
 * save, so a refused save keeps the draft and its reason.
 *
 * @param props - Field text, inherited values, state and handlers.
 * @returns The form.
 */
function SizeForm({
  values,
  changed,
  inherited,
  pending,
  onChange,
  onSave,
  onInvalid,
}: SizeFormProps) {
  const set = (key: string) => (text: string) => {
    onChange(key, text);
  };
  return (
    <form
      noValidate
      className="flex flex-col gap-1"
      onSubmit={(event) => {
        event.preventDefault();
        if (!changed) return;
        // "1e" in a number field reads as empty: it must not save as inherited.
        const unreadable = [...event.currentTarget.querySelectorAll('input')].find(
          (input) => input.validity.badInput,
        );
        if (unreadable !== undefined) {
          const label = unreadable.labels?.[0]?.textContent ?? 'this field';
          onInvalid(`Enter a number in ${label}, or leave it empty to inherit.`);
          unreadable.focus();
          return;
        }
        onSave(readSize(values));
      }}
    >
      {SANDBOX_RESOURCE_TIERS.map((tier) => (
        <TierGroup key={tier} tier={tier}>
          {SANDBOX_TIER_RESOURCES.map((resource) => {
            const bytes = resource === 'memoryBytes';
            const amount = inherited.tiers[tier][resource];
            const key = tierKey(tier, resource);
            return (
              <SizeField
                key={resource}
                name={key}
                label={bytes ? 'Memory (GiB)' : 'CPU (vCPU)'}
                resetLabel={`Reset ${TIER_TEXT[tier].toLowerCase()} ${bytes ? 'memory' : 'CPU'} to inherited`}
                value={values[key] ?? ''}
                inherited={
                  amount === undefined
                    ? undefined
                    : bytes
                      ? formatSandboxMemory(amount)
                      : `${String(amount)} vCPU`
                }
                placeholder={amount === undefined ? undefined : toText(bytes, amount)}
                disabled={pending}
                step={bytes ? 'any' : '0.001'}
                onChange={set(key)}
              />
            );
          })}
        </TierGroup>
      ))}
      <TierGroup label="Fixed for the sandbox's life">
        <SizeField
          name="diskGiB"
          label="Disk (GiB)"
          resetLabel="Reset disk to inherited"
          value={values.diskGiB ?? ''}
          inherited={
            inherited.diskBytes === undefined ? undefined : formatSandboxMemory(inherited.diskBytes)
          }
          placeholder={
            inherited.diskBytes === undefined ? undefined : toText(true, inherited.diskBytes)
          }
          disabled={pending}
          step="any"
          onChange={set('diskGiB')}
        />
        <SizeField
          name="pidsLimit"
          label="Processes (PIDs)"
          resetLabel="Reset processes to inherited"
          value={values.pidsLimit ?? ''}
          inherited={
            inherited.pidsLimit === undefined
              ? undefined
              : `${String(inherited.pidsLimit)} processes`
          }
          placeholder={
            inherited.pidsLimit === undefined ? undefined : toText(false, inherited.pidsLimit)
          }
          disabled={pending}
          step="1"
          onChange={set('pidsLimit')}
        />
      </TierGroup>
      {changed && (
        <div className="pt-2">
          <Button type="submit" variant="primary" disabled={pending}>
            Save sandbox size
          </Button>
        </div>
      )}
    </form>
  );
}

/**
 * A labelled group of two size fields: the tier's plain name on the left,
 * the fields on the right (stacked on phones).
 *
 * @param props - The tier (or a label) and its two fields.
 * @returns The group.
 */
function TierGroup({
  tier,
  label,
  children,
}: {
  tier?: SandboxResourceTier;
  label?: string;
  children: ReactNode;
}) {
  const labelId = useId();
  return (
    <div
      role="group"
      aria-labelledby={labelId}
      className="grid min-w-0 grid-cols-[minmax(0,1fr)_11rem_11rem] items-start gap-x-4 gap-y-2 border-b border-line py-3 mobile:grid-cols-1"
    >
      <span id={labelId} className="pt-6 text-ui text-ink mobile:pt-0">
        {tier === undefined ? label : TIER_TEXT[tier]}
      </span>
      {children}
    </div>
  );
}

/**
 * The "Size" section: CPU and memory of each tier, disk and processes. A
 * field left empty uses the organization's value, which the section links
 * to; "Reset to inherited" at the top clears every field at once. The
 * section holds the draft, the save and its error: the optimistic update
 * of a save changes the saved limits, and a refusal rolls them back, while
 * the draft and the reason stay.
 *
 * @param props - The project.
 * @returns The section.
 */
function SandboxSizeSection({ project }: RowProps) {
  const patch = useProjectPatch(project.id);
  const link = useOrganizationPoliciesLink();
  const organizationId = project.organizationId;
  const policy = useQuery({
    ...organizationPolicyQuery(organizationId ?? ''),
    enabled: organizationId !== undefined,
  });
  const saved = project.settings.sandboxResources;
  // Null while nothing is edited: the fields then follow the saved limits.
  const [draft, setDraft] = useState<SizeValues | null>(null);
  const [invalid, setInvalid] = useState<string | null>(null);
  const values = draft ?? sizeValues(saved);
  const changed = draft !== null && JSON.stringify(readSize(draft)) !== JSON.stringify(saved ?? {});
  useUnsavedChanges('sandbox.size', 'the sandbox size', changed);
  const save = (sandboxResources: SandboxResourceLimits | null): void => {
    const result = ProjectSettingsPatchSchema.safeParse({ sandboxResources });
    if (!result.success) {
      setInvalid(result.error.issues[0]?.message ?? 'Check the sandbox size.');
      return;
    }
    setInvalid(null);
    patch.mutate(
      { settings: result.data },
      {
        onSuccess: () => {
          setDraft(null);
        },
      },
    );
  };
  const message = invalid ?? (patch.isError ? errorMessage(patch.error) : null);
  return (
    <section aria-label="Size">
      <SectionTitle>Size</SectionTitle>
      <InheritedField
        className="pt-1"
        source={{
          label: 'Organization policy',
          link,
        }}
        overridden={saved !== undefined}
        resetting={patch.isPending}
        resetLabel="Reset the whole sandbox size to inherited"
        onReset={() => {
          save(null);
        }}
      />
      {policy.isError && (
        <FieldMessage tone="note">
          The organization's values could not be read: {errorMessage(policy.error)}
        </FieldMessage>
      )}
      <SizeForm
        values={values}
        changed={changed}
        inherited={inheritedSandboxSize(policy.data)}
        pending={patch.isPending}
        onChange={(key, text) => {
          setDraft((current) => ({ ...(current ?? sizeValues(saved)), [key]: text }));
          setInvalid(null);
        }}
        onSave={(limits) => {
          save(Object.keys(limits).length === 0 ? null : limits);
        }}
        onInvalid={setInvalid}
      />
      {message !== null && <FieldMessage className="pt-1">{message}</FieldMessage>}
    </section>
  );
}

/**
 * The Sandbox tab.
 *
 * @param props - The project.
 * @returns The tab's content.
 */
export function SandboxTab({ project }: RowProps) {
  return (
    <TabScroll>
      <SandboxImageSection key={project.id} project={project} first />
      <SandboxSizeSection project={project} />
      <section aria-label="Running">
        <SectionTitle>Running</SectionTitle>
        <IdleStopRow project={project} />
        <ExtraHostsForm key={project.settings.egress.allowedHosts.join(',')} project={project} />
        <ShareOrchestratorSandboxRow project={project} />
        <AgentExecutionRow project={project} />
      </section>
      <section aria-label="Setup and cleanup scripts">
        <SectionTitle>Setup and cleanup scripts</SectionTitle>
        <ScriptsTab project={project} />
      </section>
    </TabScroll>
  );
}
