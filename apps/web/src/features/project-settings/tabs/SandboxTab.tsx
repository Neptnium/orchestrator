import {
  formatSandboxMemory,
  GIB,
  ProjectSettingsPatchSchema,
  SANDBOX_TIER_RESOURCES,
  SandboxIdleMinutesSchema,
  type Project,
  type SandboxComputeTier,
} from '@app/protocol';
import { useQuery } from '@tanstack/react-query';
import { useId, useState, type ReactNode } from 'react';
import { errorMessage } from '../../../lib/http';
import { Button } from '../../../ui/Button';
import {
  InheritedField,
  type InheritedLink,
  type InheritedSource,
} from '../../../ui/InheritedField';
import { TextField } from '../../../ui/TextField';
import { Toggle } from '../../../ui/Toggle';
import { InlineEditor, PencilButton, SavingIndicator, SettingRow, useRowEditor } from '../controls';
import {
  inheritedSandboxSize,
  SERVER_DEFAULT,
  useSandboxSizeLink,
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
 * the shared orchestrator sandbox, then the setup and cleanup scripts.
 * Fields a project may leave empty say what they inherit
 * (`InheritedField`): the starting size comes from Settings › Sandboxes
 * (the project sets nothing else about the size), the idle timeout and the
 * image from the server.
 */

/** Props of a Sandbox row. */
interface RowProps {
  /** The project. */
  project: Project;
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

/** The starting size's text in its two fields: vCPU, and GiB for memory. */
type SizeValues = Record<TierResource, string>;

/** The plain name of the size row (the plan's "Project settings › Sandbox › Size"). */
const STARTS = 'A new sandbox starts with';

/**
 * An amount as people read it.
 *
 * @param resource - CPU or memory.
 * @param value - Cores, or bytes.
 * @returns "4 vCPU" or "4 GiB".
 */
function shown(resource: TierResource, value: number): string {
  return resource === 'cpus' ? `${String(value)} vCPU` : formatSandboxMemory(value);
}

/**
 * A stored amount as the field shows it: vCPU as is, bytes in GiB.
 *
 * @param resource - CPU or memory.
 * @param value - The amount, or undefined.
 * @returns The text, empty for undefined.
 */
function toText(resource: TierResource, value: number | undefined): string {
  if (value === undefined) return '';
  // Dividing by 2^30 is exact and String() is the shortest text that parses
  // back to the same number, so an unchanged value saves unchanged.
  return String(resource === 'memoryBytes' ? value / GIB : value);
}

/**
 * The fields' text for a stored starting size.
 *
 * @param size - The project's starting size, or undefined.
 * @returns The text of both fields.
 */
function sizeValues(size: SandboxComputeTier | undefined): SizeValues {
  return {
    cpus: toText('cpus', size?.cpus),
    memoryBytes: toText('memoryBytes', size?.memoryBytes),
  };
}

/**
 * The starting size the fields describe, with empty fields left out (a
 * field the schema refuses holds NaN).
 *
 * @param values - The fields' text.
 * @returns The starting size.
 */
function readSize(values: SizeValues): SandboxComputeTier {
  const size: SandboxComputeTier = {};
  for (const resource of SANDBOX_TIER_RESOURCES) {
    const text = values[resource];
    if (text.trim() === '') continue;
    const value = Number(text);
    size[resource] = resource === 'memoryBytes' ? Math.round(value * GIB) : value;
  }
  return size;
}

/** Props of {@link SizeField}. */
interface SizeFieldProps {
  /** CPU or memory. */
  resource: TierResource;
  /** The field's text. */
  value: string;
  /** The workspace's starting amount, if known. */
  inherited: number | undefined;
  /** Disables the field (a save runs). */
  disabled: boolean;
  /** Changes the text. */
  onChange: (text: string) => void;
}

/**
 * One starting size field: empty, it shows the workspace's value as its
 * placeholder and under it; set, "Reset to inherited" empties it (saved with
 * the form).
 *
 * @param props - Resource, text, inherited value and handler.
 * @returns The field.
 */
function SizeField({ resource, value, inherited, disabled, onChange }: SizeFieldProps) {
  const id = useId();
  const name = resource === 'cpus' ? 'CPU' : 'memory';
  const source: InheritedSource = {
    label: 'Workspace starting size',
    ...(inherited === undefined ? {} : { value: shown(resource, inherited) }),
  };
  return (
    <InheritedField
      id={`${id}-inherited`}
      source={source}
      overridden={value.trim() !== ''}
      resetLabel={`Reset the starting ${name} to inherited`}
      resetting={disabled}
      onReset={() => {
        onChange('');
      }}
    >
      <TextField
        id={id}
        name={`default.${resource}`}
        type="number"
        inputMode="decimal"
        label={resource === 'cpus' ? 'CPU (vCPU)' : 'Memory (GiB)'}
        step={resource === 'cpus' ? '0.001' : 'any'}
        min={0}
        value={value}
        disabled={disabled}
        placeholder={inherited === undefined ? 'Inherit' : toText(resource, inherited)}
        aria-describedby={`${id}-inherited`}
        onChange={(event) => {
          onChange(event.target.value);
        }}
        className="mobile:[&_input]:h-10"
      />
    </InheritedField>
  );
}

/**
 * The label and two fields of the starting size: the plain name on the
 * left, the fields on the right (stacked on phones).
 *
 * @param props - The two fields.
 * @returns The group.
 */
function SizeGroup({ children }: { children: ReactNode }) {
  const labelId = useId();
  return (
    <div
      role="group"
      aria-labelledby={labelId}
      className="grid min-w-0 grid-cols-[minmax(0,1fr)_11rem_11rem] items-start gap-x-4 gap-y-2 py-3 mobile:grid-cols-1"
    >
      <span id={labelId} className="pt-6 text-ui text-ink mobile:pt-0">
        {STARTS}
      </span>
      {children}
    </div>
  );
}

/**
 * Where the starting size comes from, and how far a project may take it:
 * "Inherited from Settings › Sandboxes › Size. Type a value to use another
 * starting size in this project, up to 4 vCPU and 4 GiB." The link is
 * followed in the app (the settings close, after asking about unsaved
 * changes) unless a modifier key asks for another tab.
 *
 * @param props - The link and the workspace's automatic approval maximum.
 * @returns The line.
 */
function SizeSource({
  link,
  maximum,
}: {
  link: InheritedLink;
  maximum: Partial<Record<TierResource, number>>;
}) {
  const { cpus, memoryBytes } = maximum;
  return (
    <p className="m-0 text-secondary text-ink-3">
      Inherited from{' '}
      <a
        href={link.href}
        className="text-ink-2 underline underline-offset-2 mobile:inline-flex mobile:min-h-10 mobile:items-center"
        onClick={(event) => {
          const elsewhere =
            event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey;
          if (link.onNavigate === undefined || elsewhere) return;
          event.preventDefault();
          link.onNavigate(link.href);
        }}
      >
        {link.label}
      </a>
      . Type a value to use another starting size in this project, up to{' '}
      {cpus !== undefined && memoryBytes !== undefined ? (
        <span className="font-medium text-ink-2">
          {shown('cpus', cpus)} and {shown('memoryBytes', memoryBytes)}
        </span>
      ) : (
        "the workspace's automatic approval maximum"
      )}
      .
    </p>
  );
}

/**
 * Refuses typed amounts above the workspace's automatic approval maximum,
 * as the server does (a stored value unchanged is accepted: the server
 * clamps it).
 *
 * @param size - The starting size typed.
 * @param saved - The stored starting size.
 * @param maximum - The workspace's automatic approval maximum, where known.
 * @returns The first refusal, or null.
 */
function aboveMaximum(
  size: SandboxComputeTier,
  saved: SandboxComputeTier | undefined,
  maximum: Partial<Record<TierResource, number>>,
): string | null {
  for (const resource of SANDBOX_TIER_RESOURCES) {
    const value = size[resource];
    const limit = maximum[resource];
    if (value === undefined || limit === undefined || value === saved?.[resource]) continue;
    if (value > limit) {
      return `A project's sandboxes can start with ${shown(resource, limit)} of ${resource === 'cpus' ? 'CPU' : 'memory'} at most: the automatic approval maximum, set in Settings › Sandboxes › Size.`;
    }
  }
  return null;
}

/**
 * The "Size" section: the starting CPU and memory of the project's
 * sandboxes. A field left empty uses the workspace's starting size; a value
 * may be lower or higher, up to the workspace's automatic approval maximum.
 * When the workspace lowered that maximum below a stored value, the
 * section says which size applies. The section holds the draft, the save
 * and its error: the optimistic update of a save changes the saved size,
 * and a refusal rolls it back, while the draft and the reason stay.
 *
 * @param props - The project.
 * @returns The section.
 */
function SandboxSizeSection({ project }: RowProps) {
  const patch = useProjectPatch(project.id);
  const link = useSandboxSizeLink();
  const organizationId = project.organizationId;
  const policy = useQuery({
    ...organizationPolicyQuery(organizationId ?? ''),
    enabled: organizationId !== undefined,
  });
  const saved = project.settings.sandboxResources?.default;
  // Null while nothing is edited: the fields then follow the saved size.
  const [draft, setDraft] = useState<SizeValues | null>(null);
  const [invalid, setInvalid] = useState<string | null>(null);
  const values = draft ?? sizeValues(saved);
  const changed = draft !== null && JSON.stringify(readSize(draft)) !== JSON.stringify(saved ?? {});
  useUnsavedChanges('sandbox.size', 'the sandbox size', changed);
  const { tiers } = inheritedSandboxSize(policy.data);
  const maximum = tiers.autoApproveMax;
  const clamped = SANDBOX_TIER_RESOURCES.flatMap((resource) => {
    const value = saved?.[resource];
    const limit = maximum[resource];
    return value === undefined || limit === undefined || value <= limit
      ? []
      : [{ resource, value, limit }];
  });
  const save = (size: SandboxComputeTier): void => {
    const sandboxResources = Object.keys(size).length === 0 ? null : { default: size };
    const result = ProjectSettingsPatchSchema.safeParse({ sandboxResources });
    if (!result.success) {
      setInvalid(result.error.issues[0]?.message ?? 'Check the sandbox size.');
      return;
    }
    const refusal = aboveMaximum(size, saved, maximum);
    if (refusal !== null) {
      setInvalid(refusal);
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
      {policy.isError && (
        <FieldMessage tone="note">
          The workspace's values could not be read: {errorMessage(policy.error)}
        </FieldMessage>
      )}
      <form
        noValidate
        className="flex flex-col gap-1 border-b border-line pb-3"
        onSubmit={(event) => {
          event.preventDefault();
          if (!changed) return;
          // "1e" in a number field reads as empty: it must not save as inherited.
          const unreadable = [...event.currentTarget.querySelectorAll('input')].find(
            (input) => input.validity.badInput,
          );
          if (unreadable !== undefined) {
            const label = unreadable.labels?.[0]?.textContent ?? 'this field';
            setInvalid(`Enter a number in ${label}, or leave it empty to inherit.`);
            unreadable.focus();
            return;
          }
          save(readSize(draft));
        }}
      >
        <SizeGroup>
          {SANDBOX_TIER_RESOURCES.map((resource) => (
            <SizeField
              key={resource}
              resource={resource}
              value={values[resource]}
              inherited={tiers.default[resource]}
              disabled={patch.isPending}
              onChange={(text) => {
                setDraft((current) => ({ ...(current ?? sizeValues(saved)), [resource]: text }));
                setInvalid(null);
              }}
            />
          ))}
        </SizeGroup>
        <SizeSource link={link} maximum={maximum} />
        {clamped.map(({ resource, value, limit }) => (
          <FieldMessage key={resource} tone="note">
            {`The workspace's automatic approval maximum is now ${shown(resource, limit)}: new sandboxes start with ${shown(resource, limit)}, not the ${shown(resource, value)} saved here.`}
          </FieldMessage>
        ))}
        {changed && (
          <div className="pt-2">
            <Button type="submit" variant="primary" disabled={patch.isPending}>
              Save sandbox size
            </Button>
          </div>
        )}
        {message !== null && <FieldMessage className="pt-1">{message}</FieldMessage>}
      </form>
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
      </section>
      <section aria-label="Setup and cleanup scripts">
        <SectionTitle>Setup and cleanup scripts</SectionTitle>
        <ScriptsTab project={project} />
      </section>
    </TabScroll>
  );
}
