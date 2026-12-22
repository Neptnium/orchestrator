import {
  ADMIN_SANDBOXES_SETTINGS_PAGE_PATH,
  type PolicySettings,
  SANDBOX_RESOURCE_TIERS,
  SANDBOX_TIER_RESOURCES,
  type SandboxComputeTier,
  type SandboxResourceLimits,
  type SandboxResourceTier,
  type SandboxSettingKey,
  type SandboxSettingsUpdate,
  type SandboxSettingsView,
  type SandboxSizeUpdate,
  SandboxIdleMinutesSchema,
  SandboxRegistrySchema,
  effectiveSandboxControls,
  GIB,
  SANDBOX_FOLDABLE_KEYS,
} from '@app/protocol';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { type ReactNode, type SubmitEvent, useId, useState } from 'react';
import { ApiRequestError, errorMessage } from '../../lib/http';
import { Button } from '../../ui/Button';
import { InheritedField } from '../../ui/InheritedField';
import { Pill } from '../../ui/Pill';
import { Select } from '../../ui/Select';
import { SettingsRow } from '../../ui/SettingsRow';
import { Spinner } from '../../ui/Spinner';
import { Textarea } from '../../ui/Textarea';
import { TextField } from '../../ui/TextField';
import { Toggle } from '../../ui/Toggle';
import { InstanceSettingsLayout } from '../instance-settings/InstanceSettingsLayout';
import { SettingsGroup } from '../instance-settings/SettingsGroup';
import { useCurrentOrganization, useOrganizationAccess } from '../organizations/access';
import {
  policyQuery,
  sandboxSettingsKeys,
  sandboxSettingsQuery,
  saveSandboxSettings,
  saveSandboxSize,
} from './api';
import {
  checkCeiling,
  fromFieldText,
  originText,
  shownAmount,
  inheritedTiers,
  shownSize,
  tierOrderError,
  type SizeResource,
  type TierDraft,
  toFieldText,
} from './size';

/** What each tier means, in the words of the page. */
const TIERS: Record<SandboxResourceTier, { label: string; inherited: string }> = {
  default: { label: 'A new sandbox starts with', inherited: 'Server starting size' },
  autoApproveMax: {
    label: 'An agent may grow it without asking, up to',
    inherited: 'Starting size',
  },
  approvalMax: { label: 'With a person’s approval, up to', inherited: 'Server limit' },
};

const RESOURCE_LABELS: Record<SizeResource, { label: string; step: string }> = {
  cpus: { label: 'CPU (vCPU)', step: '0.001' },
  memoryBytes: { label: 'Memory (GiB)', step: 'any' },
};

/** Id of the largest sandbox's CPU field, which "Raise the server limit" focuses. */
const CEILING_FIELD_ID = 'sandbox-settings-ceiling-cpus';

/**
 * Settings › Sandboxes: everything about sandbox compute on one page. The
 * size tiers of the organization's policy sit next to the largest sandbox
 * the server allows, so a refused value names the limit and how to raise it.
 * The instance administrator edits the server's limits; organization
 * administrators read them.
 *
 * @returns The page.
 */
export function SandboxSettingsPage() {
  const settings = useQuery(sandboxSettingsQuery());
  return (
    <InstanceSettingsLayout
      title="Sandboxes"
      description={
        <>
          How big sandboxes are, how many run at once, when they stop, and what they may run. The
          live list is on{' '}
          <Link to={ADMIN_SANDBOXES_SETTINGS_PAGE_PATH} className="text-accent underline">
            Running sandboxes
          </Link>
          .
        </>
      }
    >
      {settings.isPending ? (
        <Spinner label="Loading sandbox settings" />
      ) : settings.isError ? (
        <div className="flex flex-col items-start gap-2">
          <p role="alert" className="m-0 text-red">
            {errorMessage(settings.error)}
          </p>
          <Button
            onClick={() => {
              void settings.refetch();
            }}
          >
            Retry
          </Button>
        </div>
      ) : (
        <SandboxSettingsContent view={settings.data} />
      )}
    </InstanceSettingsLayout>
  );
}

function SandboxSettingsContent({ view }: { view: SandboxSettingsView }) {
  const organization = useCurrentOrganization();
  return (
    <div className="flex flex-col gap-6">
      {organization == null ? (
        <SettingsGroup title="Size">
          <p className="m-0 py-3 text-ink-2">
            Join an organization to set the size of its sandboxes. The server limit is{' '}
            {shownSize(view.ceiling)}.
          </p>
        </SettingsGroup>
      ) : (
        <SizeCard organizationId={organization.id} view={view} />
      )}
      <ServerLimitsCard view={view} />
      <RunningAtOnceCard view={view} />
      <ServerCard
        title="Stop when idle"
        view={view}
        keys={['sandboxes.idleStopMinutes']}
        render={(field) =>
          field.number(
            'sandboxes.idleStopMinutes',
            'Suspend a sandbox idle for (minutes)',
            '1',
            '0 never suspends. A suspended sandbox keeps its files and wakes on the next prompt.',
          )
        }
      />
      <ServerCard
        title="Isolation"
        view={view}
        keys={['sandboxes.isolation']}
        render={(field) => field.isolation()}
      />
      <ServerCard
        title="Project images"
        view={view}
        keys={['sandboxes.imageRegistries', 'sandboxes.dockerfileBuilds']}
        render={(field) => (
          <>
            {field.registries()}
            {field.dockerfileBuilds()}
          </>
        )}
      />
    </div>
  );
}

/** The "Server administrator" tag of a field only that role edits. */
function ServerAdministratorTag() {
  return <Pill>Server administrator</Pill>;
}

type TierText = Record<SandboxResourceTier, Record<SizeResource, string>>;

function tierText(limits: SandboxResourceLimits | undefined): TierText {
  const text = (tier: SandboxResourceTier, resource: SizeResource) =>
    toFieldText(resource, limits?.[tier]?.[resource]);
  return {
    default: { cpus: text('default', 'cpus'), memoryBytes: text('default', 'memoryBytes') },
    autoApproveMax: {
      cpus: text('autoApproveMax', 'cpus'),
      memoryBytes: text('autoApproveMax', 'memoryBytes'),
    },
    approvalMax: {
      cpus: text('approvalMax', 'cpus'),
      memoryBytes: text('approvalMax', 'memoryBytes'),
    },
  };
}

function SizeCard({ organizationId, view }: { organizationId: string; view: SandboxSettingsView }) {
  const policy = useQuery(policyQuery(organizationId));
  const access = useOrganizationAccess(undefined);
  const canEdit = access('organization.policies.manage') === null;
  if (policy.isPending) return <Spinner label="Loading the sandbox size" />;
  if (policy.isError) {
    return (
      <SettingsGroup title="Size">
        <div className="flex flex-col items-start gap-2 py-3">
          <p role="alert" className="m-0 text-red">
            {errorMessage(policy.error)}
          </p>
          <Button
            onClick={() => {
              void policy.refetch();
            }}
          >
            Retry
          </Button>
        </div>
      </SettingsGroup>
    );
  }
  return (
    <SizeForm
      organizationId={organizationId}
      settings={policy.data}
      view={view}
      canEdit={canEdit}
    />
  );
}

function SizeForm({
  organizationId,
  settings,
  view,
  canEdit,
}: {
  organizationId: string;
  settings: PolicySettings;
  view: SandboxSettingsView;
  canEdit: boolean;
}) {
  const client = useQueryClient();
  const [text, setText] = useState(() => tierText(settings.policy.sandboxResources));
  const [feedback, setFeedback] = useState<{ error: boolean; message: string } | null>(null);
  const save = useMutation({
    mutationFn: (size: SandboxSizeUpdate) => saveSandboxSize(organizationId, size),
    onSuccess: (saved) => {
      client.setQueryData(sandboxSettingsKeys.policy(organizationId), saved);
      setFeedback({ error: false, message: 'Size saved.' });
    },
    onError: (error) => {
      setFeedback({ error: true, message: errorMessage(error) });
    },
  });
  const values = SANDBOX_RESOURCE_TIERS.flatMap((tier) =>
    SANDBOX_TIER_RESOURCES.map((resource) => ({
      tier,
      resource,
      value: fromFieldText(resource, text[tier][resource]),
    })),
  );
  // What an empty field gets, from the other fields as typed (the server's rule).
  const bounds = settings.sandboxResourceBounds;
  const draft: TierDraft = {
    default: { cpus: undefined, memoryBytes: undefined },
    autoApproveMax: { cpus: undefined, memoryBytes: undefined },
    approvalMax: { cpus: undefined, memoryBytes: undefined },
  };
  for (const { tier, resource, value } of values) draft[tier][resource] = value ?? undefined;
  const inherited =
    bounds === undefined
      ? undefined
      : inheritedTiers(draft, bounds.inherited.default, bounds.ceiling);
  const above = values.some(
    ({ resource, value }) => checkCeiling(resource, value, view.ceiling)?.kind === 'above',
  );
  // The order the server checks before saving, shown under the field.
  const outOfOrder = values.some(
    ({ tier, resource }) => tierOrderError(draft, tier, resource) !== null,
  );
  const submit = (event: SubmitEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (values.some(({ value }) => value === null)) {
      setFeedback({ error: true, message: 'Enter positive numbers, or leave a field empty.' });
      return;
    }
    // Only the tiers go to the server, which keeps the rest of the policy.
    const tiers: Partial<Record<SandboxResourceTier, SandboxComputeTier>> = {};
    for (const { tier, resource, value } of values) {
      if (value === null || value === undefined) continue;
      tiers[tier] = { ...tiers[tier], [resource]: value };
    }
    setFeedback(null);
    save.mutate(tiers);
  };
  const focusCeiling = (): void => {
    document.getElementById(CEILING_FIELD_ID)?.focus();
  };
  return (
    <form onSubmit={submit} aria-label="Size" className="flex flex-col gap-3">
      <SettingsGroup title="Size">
        <fieldset disabled={!canEdit || save.isPending} className="m-0 border-0 p-0">
          <legend className="sr-only">Size tiers</legend>
          {SANDBOX_RESOURCE_TIERS.map((tier) => (
            <div
              key={tier}
              className="flex flex-col gap-2 border-b border-line py-3 desktop:flex-row desktop:items-start desktop:gap-4"
            >
              <p className="m-0 pt-1 text-ui text-ink desktop:w-64 desktop:shrink-0">
                {TIERS[tier].label}
              </p>
              <div className="grid min-w-0 flex-1 grid-cols-2 gap-3 mobile:grid-cols-1">
                {SANDBOX_TIER_RESOURCES.map((resource) => (
                  <TierField
                    key={resource}
                    tier={tier}
                    resource={resource}
                    text={text[tier][resource]}
                    inherited={inherited?.[tier][resource]}
                    orderError={tierOrderError(draft, tier, resource)}
                    view={view}
                    canManage={view.canManage}
                    onRaiseLimit={focusCeiling}
                    onChange={(value) => {
                      setText((current) => ({
                        ...current,
                        [tier]: { ...current[tier], [resource]: value },
                      }));
                    }}
                  />
                ))}
              </div>
            </div>
          ))}
        </fieldset>
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 py-3 text-secondary text-ink-2">
          <span>
            Largest sandbox this server allows:{' '}
            <span className="font-medium text-ink">{shownSize(view.ceiling)}</span>
          </span>
          <ServerAdministratorTag />
          {view.canManage && (
            <Button variant="ghost" touchTarget onClick={focusCeiling}>
              Change
            </Button>
          )}
        </div>
      </SettingsGroup>
      {canEdit ? (
        <div className="flex flex-wrap items-center gap-3">
          <Button
            type="submit"
            variant="primary"
            touchTarget
            disabled={above || outOfOrder || save.isPending}
          >
            {save.isPending ? 'Saving…' : 'Save size'}
          </Button>
          <Feedback feedback={feedback} />
        </div>
      ) : (
        <p className="m-0 text-secondary text-ink-3">
          Only an organization administrator changes the size.
        </p>
      )}
    </form>
  );
}

function TierField({
  tier,
  resource,
  text,
  inherited,
  orderError,
  view,
  canManage,
  onRaiseLimit,
  onChange,
}: {
  tier: SandboxResourceTier;
  resource: SizeResource;
  text: string;
  inherited: number | undefined;
  orderError: string | null;
  view: SandboxSettingsView;
  canManage: boolean;
  onRaiseLimit: () => void;
  onChange: (text: string) => void;
}) {
  const id = useId();
  const value = fromFieldText(resource, text);
  const check = checkCeiling(resource, value, view.ceiling);
  const { label, step } = RESOURCE_LABELS[resource];
  return (
    <InheritedField
      id={`${id}-inherited`}
      source={{
        label: TIERS[tier].inherited,
        ...(inherited === undefined ? {} : { value: shownAmount(resource, inherited) }),
      }}
      overridden={text.trim() !== ''}
      resetLabel={`Reset ${TIERS[tier].label.toLowerCase()} ${resource === 'cpus' ? 'CPU' : 'memory'}`}
      onReset={() => {
        onChange('');
      }}
    >
      <TextField
        id={id}
        name={`${tier}.${resource}`}
        type="number"
        inputMode="decimal"
        label={label}
        step={step}
        min={0}
        value={text}
        placeholder={inherited === undefined ? 'Inherit' : toFieldText(resource, inherited)}
        aria-describedby={`${id}-inherited`}
        error={
          value === null
            ? 'Enter a positive number.'
            : check?.kind === 'above'
              ? check.message
              : (orderError ?? undefined)
        }
        hint={check?.kind === 'at' ? check.message : undefined}
        onChange={(event) => {
          onChange(event.target.value);
        }}
        className="mobile:[&_input]:h-10"
      />
      {check?.kind === 'above' &&
        (canManage ? (
          <Button variant="ghost" touchTarget className="self-start" onClick={onRaiseLimit}>
            Raise the server limit
          </Button>
        ) : (
          <p className="m-0 text-secondary text-ink-3">
            Ask the server administrator to raise the server limit.
          </p>
        ))}
    </InheritedField>
  );
}

/** Draft text of the server's settings, by key. */
type ServerDraft = Partial<Record<SandboxSettingKey, string>>;

/**
 * The field of the disk cap of one sandbox: a value of the workspace policy,
 * edited on the Server limits card like a setting.
 */
const DISK = 'policy.diskBytes' as SandboxSettingKey;

/**
 * The removal of the workspace policy's process cap, where the provider
 * cannot enforce one (Kubernetes): edited like a setting, sent as
 * `removePolicyPidsLimit`.
 */
const PIDS_CAP = 'policy.pidsLimit' as SandboxSettingKey;

/** The least processes the server setting accepts (`sandboxes.pidsLimit`). */
const PIDS_SETTING_MIN = 16;

/**
 * Whether the workspace policy caps processes below what the server setting
 * can hold (valid in the policy, for example 8): such a cap is never folded
 * into the setting, it stays in effect on top of it.
 * @param view - The settings.
 * @returns True for such a cap.
 */
function legacyPidsCap(view: SandboxSettingsView): boolean {
  return view.policy.pidsLimit !== null && view.policy.pidsLimit < PIDS_SETTING_MIN;
}

/**
 * Says what a save would loosen of the workspace policy's restrictions,
 * before it is made: the settings it folds and that let more run.
 * @param view - The settings.
 * @param update - The save the fields describe.
 * @returns One phrase per restriction it replaces with a looser value.
 */
function loosened(view: SandboxSettingsView, update: SandboxSettingsUpdate): string[] {
  const { policy } = view;
  const fold = update.fold ?? [];
  const out: string[] = [];
  if (
    fold.includes('sandboxes.isolation') &&
    update['sandboxes.isolation'] === 'standard' &&
    policy.requireHardenedSandbox
  ) {
    out.push('new sandboxes are no longer hardened');
  }
  const registries = update['sandboxes.imageRegistries'];
  if (
    fold.includes('sandboxes.imageRegistries') &&
    registries !== undefined &&
    policy.allowedImageRegistries !== null
  ) {
    const added = registries.filter((host) => !policy.allowedImageRegistries?.includes(host));
    if (added.length > 0) out.push(`projects may pull images from ${added.join(', ')}`);
  }
  if (
    fold.includes('sandboxes.dockerfileBuilds') &&
    update['sandboxes.dockerfileBuilds'] === true &&
    policy.allowDockerfileBuilds === false
  ) {
    out.push('projects may build their image from a Dockerfile');
  }
  const pids = update['sandboxes.pidsLimit'];
  if (
    fold.includes('sandboxes.pidsLimit') &&
    pids !== undefined &&
    policy.pidsLimit !== null &&
    pids > policy.pidsLimit
  ) {
    out.push(`a sandbox may run ${String(pids)} processes instead of ${String(policy.pidsLimit)}`);
  }
  return out;
}

function draftOf(view: SandboxSettingsView): ServerDraft {
  const { values } = view;
  // The four single-home controls show the value in effect.
  const effective = effectiveSandboxControls(values, view.policy);
  const max = values['sandboxes.resourceMax'];
  return {
    'sandboxes.defaultCpus': toFieldText('cpus', values['sandboxes.defaultCpus']),
    'sandboxes.defaultMemoryBytes': toFieldText(
      'memoryBytes',
      values['sandboxes.defaultMemoryBytes'],
    ),
    // A policy cap below what the setting accepts stays the policy's: the
    // field then edits the server's own cap.
    'sandboxes.pidsLimit': String(
      legacyPidsCap(view) ? values['sandboxes.pidsLimit'] : effective.pidsLimit.value,
    ),
    'sandboxes.maxRunning': String(values['sandboxes.maxRunning']),
    ...Object.fromEntries(
      RUNNING_LIMIT_KEYS.map((key) => [key, values[key] === null ? '' : String(values[key])]),
    ),
    'sandboxes.idleStopMinutes': String(values['sandboxes.idleStopMinutes']),
    'sandboxes.isolation': effective.isolation.value,
    'sandboxes.imageRegistries': effective.imageRegistries.value.join('\n'),
    'sandboxes.dockerfileBuilds': String(effective.dockerfileBuilds.value),
    [DISK]: view.policy.diskBytes === null ? '' : String(view.policy.diskBytes / GIB),
    // The two halves of the largest sandbox are edited as two fields.
    ...({
      'ceiling.cpus': toFieldText('cpus', max?.cpus),
      'ceiling.memoryBytes': toFieldText('memoryBytes', max?.memoryBytes),
    } as ServerDraft),
  };
}

/**
 * The setting a field edits: the two halves of the largest sandbox are one.
 * @param key - The field's draft key.
 * @returns The setting.
 */
function settingOfField(key: string): SandboxSettingKey {
  return (key.startsWith('ceiling.') ? 'sandboxes.resourceMax' : key) as SandboxSettingKey;
}

/**
 * The saved text of every field of a setting.
 * @param saved - The fields' text from the saved settings.
 * @param setting - The setting.
 * @returns Its fields and their text.
 */
function fieldsOf(
  saved: ServerDraft,
  setting: SandboxSettingKey,
): Record<string, string | undefined> {
  const all = saved as Record<string, string | undefined>;
  return setting === 'sandboxes.resourceMax'
    ? { 'ceiling.cpus': all['ceiling.cpus'], 'ceiling.memoryBytes': all['ceiling.memoryBytes'] }
    : { [setting]: all[setting] };
}

/**
 * Reads the update a card's fields describe.
 * @param keys - The card's settings.
 * @param draft - The fields' text.
 * @returns The update, or the message of the first field that cannot be read.
 */
function updateOf(
  keys: readonly SandboxSettingKey[],
  draft: Record<string, string | undefined>,
): SandboxSettingsUpdate | string {
  const update: SandboxSettingsUpdate = {};
  const whole = (key: SandboxSettingKey, minimum: number): number | string => {
    const value = Number(draft[key]);
    return Number.isInteger(value) && value >= minimum
      ? value
      : `Enter a whole number of at least ${String(minimum)}.`;
  };
  for (const key of keys) {
    switch (key) {
      case 'sandboxes.defaultCpus':
      case 'sandboxes.defaultMemoryBytes': {
        const resource = key === 'sandboxes.defaultCpus' ? 'cpus' : 'memoryBytes';
        const value = fromFieldText(resource, draft[key] ?? '');
        if (value === null || value === undefined) return 'Enter the starting size.';
        update[key] = value;
        break;
      }
      case 'sandboxes.resourceMax': {
        const cpus = fromFieldText('cpus', draft['ceiling.cpus'] ?? '');
        const memoryBytes = fromFieldText('memoryBytes', draft['ceiling.memoryBytes'] ?? '');
        if (cpus === null || memoryBytes === null) return 'Enter positive numbers.';
        if ((cpus === undefined) !== (memoryBytes === undefined)) {
          return 'Enter both the CPU and the memory of the largest sandbox, or neither.';
        }
        update[key] =
          cpus === undefined || memoryBytes === undefined ? null : { cpus, memoryBytes };
        break;
      }
      case 'sandboxes.runningTotal':
      case 'sandboxes.runningPerPerson':
      case 'sandboxes.runningPerProject':
      case 'sandboxes.sessionsTotal':
      case 'sandboxes.sessionsPerPerson': {
        if ((draft[key] ?? '').trim() === '') {
          update[key] = null;
          break;
        }
        const value = whole(key, 0);
        if (typeof value === 'string') return value;
        update[key] = value;
        break;
      }
      case 'sandboxes.pidsLimit':
      case 'sandboxes.maxRunning': {
        const value = whole(key, key === 'sandboxes.pidsLimit' ? 16 : 1);
        if (typeof value === 'string') return value;
        update[key] = value;
        break;
      }
      case 'sandboxes.idleStopMinutes': {
        const parsed = SandboxIdleMinutesSchema.safeParse(Number(draft[key]));
        if (!parsed.success || (draft[key] ?? '').trim() === '') {
          return 'Enter minutes between 0 and 525600.';
        }
        update[key] = parsed.data;
        break;
      }
      case 'sandboxes.isolation':
        update[key] = draft[key] === 'hardened' ? 'hardened' : 'standard';
        break;
      case 'sandboxes.imageRegistries': {
        const registries = [
          ...new Set(
            (draft[key] ?? '')
              .split(/[\s,]+/)
              .map((line) => line.trim())
              .filter(Boolean),
          ),
        ];
        const invalid = registries.find((host) => !SandboxRegistrySchema.safeParse(host).success);
        if (invalid !== undefined) return `${invalid} is not a registry host.`;
        update[key] = registries.sort();
        break;
      }
      case 'sandboxes.dockerfileBuilds':
        update[key] = draft[key] === 'true';
        break;
    }
  }
  return update;
}

/** The limits of Settings › Sandboxes › Running at once, null when none is set. */
const RUNNING_LIMIT_KEYS = [
  'sandboxes.runningTotal',
  'sandboxes.runningPerPerson',
  'sandboxes.runningPerProject',
  'sandboxes.sessionsTotal',
  'sandboxes.sessionsPerPerson',
] as const satisfies readonly SandboxSettingKey[];

/**
 * "Running at once": the server limit, then the limits of sandboxes in
 * total, per person and per project; the session limits under Advanced,
 * open when one is set. They moved here from the budgets and the policy.
 *
 * @param props - The settings.
 * @returns The card.
 */
function RunningAtOnceCard({ view }: { view: SandboxSettingsView }) {
  const sessionsSet =
    view.values['sandboxes.sessionsTotal'] !== null ||
    view.values['sandboxes.sessionsPerPerson'] !== null;
  return (
    <ServerCard
      title="Running at once"
      tagged
      view={view}
      keys={['sandboxes.maxRunning', ...RUNNING_LIMIT_KEYS]}
      render={(field) => (
        <>
          {field.number(
            'sandboxes.maxRunning',
            'Server limit: sandboxes running at once on this server',
            '1',
          )}
          {field.limit('sandboxes.runningTotal', 'Sandboxes in total')}
          {field.limit('sandboxes.runningPerPerson', 'Sandboxes per person')}
          {field.limit('sandboxes.runningPerProject', 'Sandboxes per project')}
          <details open={sessionsSet} className="border-b border-line py-2.5">
            <summary className="cursor-pointer text-secondary text-ink-2 mobile:py-2.5">
              Advanced · sessions open at once
            </summary>
            {field.limit('sandboxes.sessionsTotal', 'Sessions in total')}
            {field.limit('sandboxes.sessionsPerPerson', 'Sessions per person')}
          </details>
        </>
      )}
    />
  );
}

/** The fields a server card draws, bound to its draft. */
interface ServerFields {
  number: (key: SandboxSettingKey, label: string, step: string, hint?: string) => ReactNode;
  /** A limit that may be empty: no limit. */
  limit: (key: SandboxSettingKey, label: string) => ReactNode;
  isolation: () => ReactNode;
  registries: () => ReactNode;
  dockerfileBuilds: () => ReactNode;
  ceiling: () => ReactNode;
  startingSize: () => ReactNode;
  /** The disk cap of one sandbox (a value of the workspace policy). */
  disk: () => ReactNode;
  /** Where the provider cannot enforce it: the action that removes it. */
  removeDisk: () => ReactNode;
  /** Where the provider cannot enforce one: the policy's process cap, and its removal. */
  policyPidsCap: () => ReactNode;
}

function ServerLimitsCard({ view }: { view: SandboxSettingsView }) {
  // The disk cap only binds where the provider enforces it; elsewhere it is
  // shown when the policy holds one, so that it can be removed.
  const disk = view.disk.capped || view.policy.diskBytes !== null;
  return (
    <ServerCard
      title="Server limits"
      tagged
      view={view}
      keys={['sandboxes.resourceMax', 'sandboxes.defaultCpus', 'sandboxes.defaultMemoryBytes']}
      extraKeys={view.provider === 'kubernetes' ? [] : ['sandboxes.pidsLimit']}
      render={(field) => (
        <>
          {field.ceiling()}
          {field.startingSize()}
          {view.provider !== 'kubernetes' &&
            field.number('sandboxes.pidsLimit', 'Processes in one sandbox', '1')}
          {disk && field.disk()}
          {disk && field.removeDisk()}
          {view.provider === 'kubernetes' &&
            view.policy.pidsLimit !== null &&
            field.policyPidsCap()}
        </>
      )}
    />
  );
}

function ServerCard({
  title,
  view,
  keys,
  extraKeys = [],
  tagged = false,
  render,
}: {
  title: string;
  view: SandboxSettingsView;
  keys: readonly SandboxSettingKey[];
  extraKeys?: readonly SandboxSettingKey[];
  tagged?: boolean;
  render: (fields: ServerFields) => ReactNode;
}) {
  const client = useQueryClient();
  // Edited fields only: every other field shows the latest saved settings.
  const [draft, setDraft] = useState<Record<string, string | undefined>>({});
  const [feedback, setFeedback] = useState<{ error: boolean; message: string } | null>(null);
  // The settings whose fields were changed: only they are sent, so a value
  // another administrator saved meanwhile in another field is kept.
  const [edited, setEdited] = useState<ReadonlySet<SandboxSettingKey>>(() => new Set());
  const all = [...keys, ...extraKeys];
  const save = useMutation({
    mutationFn: saveSandboxSettings,
    onSuccess: (saved) => {
      client.setQueryData(sandboxSettingsKeys.settings, saved);
      setEdited(new Set());
      setDraft({});
      // The ceiling bounds the policy's tiers: their page reads it again.
      void client.invalidateQueries({ queryKey: ['policies'] });
      setFeedback({ error: false, message: `${title} saved.` });
    },
    onError: (error) => {
      setFeedback({ error: true, message: errorMessage(error) });
      // The policy changed since this page was read: show what applies now.
      if (error instanceof ApiRequestError && error.status === 409) {
        void client.invalidateQueries({ queryKey: sandboxSettingsKeys.settings });
      }
    },
  });
  const formId = useId();
  const readOnly = !view.canManage || save.isPending;
  const saved = draftOf(view);
  const editedField = (key: string): boolean => edited.has(settingOfField(key));
  const value = (key: string): string | undefined =>
    editedField(key) ? draft[key] : (saved as Record<string, string | undefined>)[key];
  const set = (key: string, text: string): void => {
    const setting = settingOfField(key);
    setDraft((current) => ({
      // The first edit of a setting starts from its saved fields (both halves
      // of the largest sandbox).
      ...(edited.has(setting) ? current : { ...current, ...fieldsOf(saved, setting) }),
      [key]: text,
    }));
    setEdited((current) => new Set([...current, setting]));
  };
  const controls = effectiveSandboxControls(view.values, view.policy);
  const decidedByPolicy: Partial<Record<SandboxSettingKey, boolean>> = {
    'sandboxes.isolation': controls.isolation.source === 'policy',
    'sandboxes.imageRegistries': controls.imageRegistries.source === 'policy',
    'sandboxes.dockerfileBuilds': controls.dockerfileBuilds.source === 'policy',
    'sandboxes.pidsLimit': controls.pidsLimit.source === 'policy' && !legacyPidsCap(view),
  };
  const origin = (key: SandboxSettingKey): string =>
    key === 'sandboxes.pidsLimit' && legacyPidsCap(view)
      ? `The workspace policy caps processes at ${String(view.policy.pidsLimit)}, below the ${String(PIDS_SETTING_MIN)} this field accepts: that cap stays in effect.`
      : decidedByPolicy[key] === true
        ? 'Set by the workspace policy (Policies page): saving here makes this the one setting.'
        : originText(view.origins[key], view.variables[key]);
  // The save the fields describe: the settings changed, and the policy
  // refinements it replaces (explicitly, `fold`), never a policy cap the
  // setting cannot hold.
  const describe = (): SandboxSettingsUpdate | string => {
    const changed = all.filter((key) => edited.has(key));
    const update = updateOf(changed, { ...saved, ...draft });
    if (typeof update === 'string') return update;
    const fold = SANDBOX_FOLDABLE_KEYS.filter(
      (key) => changed.includes(key) && !(key === 'sandboxes.pidsLimit' && legacyPidsCap(view)),
    );
    // A fold says which restrictions it saw: the server refuses it if the
    // policy changed since.
    return fold.length === 0 ? update : { ...update, fold, expected: view.policy };
  };
  const preview = describe();
  const warnings = typeof preview === 'string' ? [] : loosened(view, preview);
  const submit = (event: SubmitEvent<HTMLFormElement>): void => {
    event.preventDefault();
    const changed = all.filter((key) => edited.has(key));
    if (changed.length === 0 && !edited.has(DISK) && !edited.has(PIDS_CAP)) {
      setFeedback({ error: false, message: 'Nothing to save.' });
      return;
    }
    const update = describe();
    if (typeof update === 'string') {
      setFeedback({ error: true, message: update });
      return;
    }
    if (edited.has(DISK)) {
      const text = (draft[DISK] ?? '').trim();
      const gib = Number(text);
      if (text !== '' && (!Number.isFinite(gib) || gib <= 0)) {
        setFeedback({ error: true, message: 'Enter the disk cap in GiB, or leave it empty.' });
        return;
      }
      update.diskBytes = text === '' ? null : Math.round(gib * GIB);
    }
    if (edited.has(PIDS_CAP)) update.removePolicyPidsLimit = true;
    setFeedback(null);
    save.mutate(update);
  };
  const number = (key: SandboxSettingKey, label: string, step: string, hint?: string) => (
    <TextField
      key={key}
      className="py-2.5 mobile:[&_input]:h-10"
      type="number"
      inputMode="numeric"
      label={label}
      step={step}
      min={0}
      readOnly={readOnly}
      value={value(key) ?? ''}
      hint={[hint, origin(key)].filter(Boolean).join(' ')}
      onChange={(event) => {
        set(key, event.target.value);
      }}
    />
  );
  const fields: ServerFields = {
    number,
    limit: (key, label) => (
      <TextField
        key={key}
        className="py-2.5 mobile:[&_input]:h-10"
        type="number"
        inputMode="numeric"
        label={label}
        step="1"
        min={0}
        placeholder="No limit"
        readOnly={readOnly}
        value={value(key) ?? ''}
        hint={`Empty: no limit. ${origin(key)}`}
        onChange={(event) => {
          set(key, event.target.value);
        }}
      />
    ),
    isolation: () => (
      <SettingsRow
        label="Isolation of new sandboxes"
        description={`Hardened runs the agent as a non-root user with no Linux capabilities, a read-only root filesystem and the runtime's default seccomp profile; tools that install system packages may fail. ${origin('sandboxes.isolation')}`}
        control={({ labelId, descriptionId }) => (
          <Select
            aria-labelledby={labelId}
            aria-describedby={descriptionId}
            disabled={readOnly}
            value={value('sandboxes.isolation')}
            onChange={(event) => {
              set('sandboxes.isolation', event.target.value);
            }}
          >
            <option value="standard">Standard</option>
            <option value="hardened">Hardened</option>
          </Select>
        )}
      />
    ),
    registries: () => (
      <div className="flex flex-col gap-1 py-2.5">
        <Textarea
          label="Registries projects may pull their image from"
          rows={3}
          placeholder="registry.example.com"
          readOnly={readOnly}
          value={value('sandboxes.imageRegistries') ?? ''}
          aria-describedby={`${formId}-registries`}
          onChange={(event) => {
            set('sandboxes.imageRegistries', event.target.value);
          }}
        />
        <p id={`${formId}-registries`} className="m-0 text-secondary text-ink-3">
          One host per line. Empty: projects use the built-in image.{' '}
          {origin('sandboxes.imageRegistries')}
        </p>
      </div>
    ),
    dockerfileBuilds: () => (
      <SettingsRow
        label="Build from a Dockerfile"
        description={`Projects may build their sandbox image from a Dockerfile in their repository. ${origin('sandboxes.dockerfileBuilds')}`}
        control={({ labelId }) => (
          <Toggle
            aria-labelledby={labelId}
            touchTarget
            disabled={readOnly}
            checked={value('sandboxes.dockerfileBuilds') === 'true'}
            onCheckedChange={(checked) => {
              set('sandboxes.dockerfileBuilds', String(checked));
            }}
          />
        )}
      />
    ),
    ceiling: () => (
      <div className="flex flex-col gap-1 py-2.5">
        <p className="m-0 text-ui text-ink">Largest sandbox this server allows</p>
        <div className="grid grid-cols-2 gap-3 mobile:grid-cols-1">
          <TextField
            id={CEILING_FIELD_ID}
            type="number"
            inputMode="decimal"
            label="CPU (vCPU)"
            step="0.001"
            min={0}
            readOnly={readOnly}
            value={value('ceiling.cpus') ?? ''}
            placeholder={toFieldText('cpus', view.values['sandboxes.defaultCpus'])}
            onChange={(event) => {
              set('ceiling.cpus', event.target.value);
            }}
            className="mobile:[&_input]:h-10"
          />
          <TextField
            type="number"
            inputMode="decimal"
            label="Memory (GiB)"
            step="any"
            min={0}
            readOnly={readOnly}
            value={value('ceiling.memoryBytes') ?? ''}
            placeholder={toFieldText('memoryBytes', view.values['sandboxes.defaultMemoryBytes'])}
            onChange={(event) => {
              set('ceiling.memoryBytes', event.target.value);
            }}
            className="mobile:[&_input]:h-10"
          />
        </div>
        <p className="m-0 text-secondary text-ink-3">
          {view.values['sandboxes.resourceMax'] === null
            ? 'Empty: the starting size, so no sandbox can grow. '
            : 'At least the starting size. '}
          {origin('sandboxes.resourceMax')}
        </p>
      </div>
    ),
    disk: () => (
      <TextField
        key={DISK}
        className="py-2.5 mobile:[&_input]:h-10"
        type="number"
        inputMode="decimal"
        label="Disk of one sandbox (GiB)"
        step="any"
        min={0}
        placeholder={
          view.disk.volumeBytes === null
            ? 'No cap'
            : toFieldText('memoryBytes', view.disk.volumeBytes)
        }
        // Where it cannot be enforced, the only change is removing it.
        readOnly={readOnly || !view.disk.capped}
        value={value(DISK) ?? ''}
        hint={
          view.disk.capped
            ? `Empty: the volume of a sandbox${view.disk.volumeBytes === null ? '' : ` (${shownAmount('memoryBytes', view.disk.volumeBytes)})`}.`
            : 'This provider cannot enforce a disk cap, and sessions are refused while one is set: empty it.'
        }
        onChange={(event) => {
          set(DISK, event.target.value);
        }}
      />
    ),
    policyPidsCap: () => (
      <div key={PIDS_CAP} className="flex flex-col gap-1 py-2.5">
        <TextField
          type="number"
          label="Process cap of the workspace policy"
          readOnly
          value={edited.has(PIDS_CAP) ? '' : String(view.policy.pidsLimit)}
          placeholder="Removed when saved"
          hint="Kubernetes cannot enforce a process cap per sandbox, and sessions are refused while one is set: remove it."
        />
        {view.canManage && !edited.has(PIDS_CAP) && (
          <Button
            variant="ghost"
            touchTarget
            className="self-start"
            onClick={() => {
              set(PIDS_CAP, 'remove');
            }}
          >
            Remove the process cap
          </Button>
        )}
      </div>
    ),
    removeDisk: () =>
      !view.disk.capped && view.canManage && (value(DISK) ?? '') !== '' ? (
        <Button
          key="remove-disk"
          variant="ghost"
          touchTarget
          className="self-start"
          onClick={() => {
            set(DISK, '');
          }}
        >
          Remove the disk cap
        </Button>
      ) : null,
    startingSize: () => (
      <div className="flex flex-col gap-1 py-2.5">
        <p className="m-0 text-ui text-ink">Starting size when the policy sets none</p>
        <div className="grid grid-cols-2 gap-3 mobile:grid-cols-1">
          <TextField
            type="number"
            inputMode="decimal"
            label="CPU (vCPU)"
            step="0.001"
            min={0}
            readOnly={readOnly}
            value={value('sandboxes.defaultCpus') ?? ''}
            onChange={(event) => {
              set('sandboxes.defaultCpus', event.target.value);
            }}
            className="mobile:[&_input]:h-10"
          />
          <TextField
            type="number"
            inputMode="decimal"
            label="Memory (GiB)"
            step="any"
            min={0}
            readOnly={readOnly}
            value={value('sandboxes.defaultMemoryBytes') ?? ''}
            onChange={(event) => {
              set('sandboxes.defaultMemoryBytes', event.target.value);
            }}
            className="mobile:[&_input]:h-10"
          />
        </div>
        <p className="m-0 text-secondary text-ink-3">{origin('sandboxes.defaultCpus')}</p>
      </div>
    ),
  };
  return (
    <form onSubmit={submit} aria-label={title} className="flex flex-col gap-3">
      <SettingsGroup title={title}>
        {tagged && (
          <div className="flex items-center gap-2 pt-3">
            <ServerAdministratorTag />
          </div>
        )}
        {render(fields)}
      </SettingsGroup>
      {view.canManage && warnings.length > 0 && (
        <p role="status" className="m-0 text-secondary text-ink-2">
          This replaces the workspace restriction: {warnings.join('; ')}.
        </p>
      )}
      {view.canManage ? (
        <div className="flex flex-wrap items-center gap-3">
          <Button type="submit" variant="primary" touchTarget disabled={save.isPending}>
            {save.isPending ? 'Saving…' : `Save ${title.toLowerCase()}`}
          </Button>
          <Feedback feedback={feedback} />
        </div>
      ) : (
        <p className="m-0 text-secondary text-ink-3">Only the server administrator changes this.</p>
      )}
    </form>
  );
}

function Feedback({ feedback }: { feedback: { error: boolean; message: string } | null }) {
  if (feedback === null) return null;
  return (
    <span
      role={feedback.error ? 'alert' : 'status'}
      className={feedback.error ? 'text-red' : 'text-ink-2'}
    >
      {feedback.message}
    </span>
  );
}
