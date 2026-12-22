import {
  AGENT_DRIVER_IDS,
  AGENT_DRIVER_LABELS,
  APPROVAL_MODES,
  APPROVAL_MODE_INFO,
  OrganizationPolicySchema,
  PolicySettingsSchema,
  type OrganizationPolicy,
  type PolicySettings,
  type SandboxResourceLimits,
} from '@app/protocol';
import { Link } from '@tanstack/react-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type ReactNode } from 'react';
import { apiJson, errorMessage } from '../../lib/http';
import { Button } from '../../ui/Button';
import { TextField } from '../../ui/TextField';
import { meQuery } from '../auth/queries';
import { movedPolicySettings } from '../instance-settings/policy-homes';
import { FieldMessage, SectionTitle } from '../project-settings/layout';
import { sessionKeys } from '../session/queries';

function readList(data: FormData, key: string): string[] {
  const value = data.get(key);
  return (typeof value === 'string' ? value : '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

const sandboxQuotaFields = [
  { name: 'perUser', label: 'Active sandboxes per user' },
  { name: 'perProject', label: 'Active sandboxes per project' },
] as const;

function RestrictList({
  name,
  label,
  enabled,
  children,
}: {
  name: string;
  label: string;
  enabled: boolean;
  children: ReactNode;
}) {
  const [checked, setChecked] = useState(enabled);
  return (
    <div className="flex flex-col gap-2">
      <label className="flex items-start gap-2 text-ui">
        <input
          type="checkbox"
          name={name}
          checked={checked}
          onChange={(event) => {
            setChecked(event.target.checked);
          }}
          className="mt-1 accent-accent"
        />
        {label}
      </label>
      <fieldset disabled={!checked} className="m-0 flex min-w-0 flex-col gap-2 border-0 p-0 pl-5">
        {children}
      </fieldset>
    </div>
  );
}

const GIB = 1024 ** 3;

/** The policy fields this page still edits; every other field has its own page. */
const OWN_FIELDS = [
  'allowedAgents',
  'allowedModels',
  'maxApprovalMode',
  'requireHardenedSandbox',
  'sandboxConcurrency',
  'allowedImageRegistries',
  'allowDockerfileBuilds',
  'allowAnonymousArtifactLinks',
] as const satisfies readonly (keyof OrganizationPolicy)[];

/**
 * What the form edits: its own fields (undefined clears one) and the disk
 * and process caps of the sandbox resources, whose size tiers are edited on
 * Sandboxes.
 */
type OwnPolicyFields = Pick<OrganizationPolicy, (typeof OWN_FIELDS)[number]> & {
  caps: Pick<SandboxResourceLimits, 'diskBytes' | 'pidsLimit'>;
};

/**
 * Puts the form's fields on a policy, leaving every other field as it is
 * there (and the size tiers of its sandbox resources).
 *
 * @param stored - The policy to write on: a copy read right before the save.
 * @param own - The form's fields.
 * @returns The policy to save.
 */
function withOwnPolicyFields(stored: OrganizationPolicy, own: OwnPolicyFields): OrganizationPolicy {
  // Exactly the fields of this page, each one even when cleared (undefined).
  const fields = Object.fromEntries(OWN_FIELDS.map((field) => [field, own[field]]));
  const { caps } = own;
  const { diskBytes: _disk, pidsLimit: _pids, ...tiers } = stored.sandboxResources ?? {};
  const resources: SandboxResourceLimits = { ...tiers, ...caps };
  return {
    ...stored,
    ...fields,
    sandboxResources: Object.keys(resources).length === 0 ? undefined : resources,
  };
}

/**
 * Reads the disk and process caps from the form.
 *
 * @param data - The form data.
 * @returns The caps that are set.
 */
function readCaps(data: FormData): OwnPolicyFields['caps'] {
  const caps: OwnPolicyFields['caps'] = {};
  const disk = data.get('diskGiB');
  if (typeof disk === 'string' && disk !== '') caps.diskBytes = Math.round(Number(disk) * GIB);
  const pids = data.get('pidsLimit');
  if (typeof pids === 'string' && pids !== '') caps.pidsLimit = Number(pids);
  return caps;
}

function PolicyForm({
  settings,
  pending,
  canEditAnonymousArtifacts,
  onSave,
}: {
  settings: OrganizationPolicy;
  pending: boolean;
  canEditAnonymousArtifacts: boolean;
  onSave: (fields: OwnPolicyFields) => void;
}) {
  const [error, setError] = useState<string | null>(null);
  return (
    <form
      className="flex flex-col items-start gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        const data = new FormData(event.currentTarget);
        const sandboxConcurrency = Object.fromEntries(
          sandboxQuotaFields.flatMap(({ name }) => {
            const value = data.get(name);
            return typeof value === 'string' && value !== '' ? [[name, Number(value)]] : [];
          }),
        );
        const own: OwnPolicyFields = {
          allowedAgents: data.has('restrictAgents') ? data.getAll('agent') : undefined,
          allowedModels: data.has('restrictModels')
            ? Object.fromEntries(AGENT_DRIVER_IDS.map((driver) => [driver, readList(data, driver)]))
            : undefined,
          maxApprovalMode: data.get('maxApprovalMode') || undefined,
          requireHardenedSandbox: data.has('requireHardenedSandbox') || undefined,
          caps: readCaps(data),
          sandboxConcurrency:
            Object.keys(sandboxConcurrency).length === 0 ? undefined : sandboxConcurrency,
          allowedImageRegistries: data.has('restrictRegistries')
            ? readList(data, 'registries')
            : undefined,
          allowDockerfileBuilds: data.has('blockBuilds') ? false : undefined,
          allowAnonymousArtifactLinks: data.has('blockAnonymousArtifacts') ? false : undefined,
        } as OwnPolicyFields;
        // Checked against the policy as loaded; the save checks again on a fresh copy.
        const parsed = OrganizationPolicySchema.safeParse(withOwnPolicyFields(settings, own));
        if (!parsed.success) {
          const issue = parsed.error.issues[0];
          const field = issue?.path.join('.') ?? '';
          setError(
            field === '' ? 'Check the policy fields.' : `Check ${field}. ${issue?.message ?? ''}`,
          );
          return;
        }
        setError(null);
        onSave(own);
      }}
    >
      <fieldset disabled={pending} className="m-0 flex w-full flex-col gap-4 border-0 p-0">
        <SectionTitle first>Agents and approvals</SectionTitle>
        <RestrictList
          name="restrictAgents"
          label="Limit the allowed agents"
          enabled={settings.allowedAgents !== undefined}
        >
          {AGENT_DRIVER_IDS.map((driver) => (
            <label key={driver} className="flex items-center gap-2 text-ui">
              <input
                type="checkbox"
                name="agent"
                value={driver}
                defaultChecked={settings.allowedAgents?.includes(driver)}
              />
              {AGENT_DRIVER_LABELS[driver]}
            </label>
          ))}
        </RestrictList>
        <RestrictList
          name="restrictModels"
          label="Require an explicitly allowed model"
          enabled={settings.allowedModels !== undefined}
        >
          {AGENT_DRIVER_IDS.map((driver) => (
            <TextField
              key={driver}
              name={driver}
              label={`${AGENT_DRIVER_LABELS[driver]} model IDs`}
              defaultValue={settings.allowedModels?.[driver]?.join(', ')}
              placeholder="Separate IDs with commas"
            />
          ))}
        </RestrictList>
        <label className="flex flex-col gap-1.5 text-secondary font-medium text-ink-2">
          Maximum approval mode
          <select
            name="maxApprovalMode"
            defaultValue={settings.maxApprovalMode ?? ''}
            className="h-[34px] rounded-control border border-input-stroke bg-surface px-2.5 text-ui text-ink"
          >
            <option value="">Inherit</option>
            {APPROVAL_MODES.map((mode) => (
              <option key={mode} value={mode}>
                {APPROVAL_MODE_INFO[mode].label}
              </option>
            ))}
          </select>
        </label>
        <SectionTitle>Sandbox</SectionTitle>
        <div className="grid gap-3 sm:grid-cols-2">
          <TextField
            name="diskGiB"
            type="number"
            inputMode="decimal"
            label="Disk (GiB)"
            step="any"
            min={0}
            defaultValue={
              settings.sandboxResources?.diskBytes === undefined
                ? ''
                : String(settings.sandboxResources.diskBytes / GIB)
            }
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
            defaultValue={settings.sandboxResources?.pidsLimit ?? ''}
            placeholder="Inherit"
            hint="Fixed for the sandbox’s life."
            className="mobile:[&_input]:h-10"
          />
        </div>
        <label className="flex items-center gap-2 text-ui">
          <input
            type="checkbox"
            name="requireHardenedSandbox"
            defaultChecked={settings.requireHardenedSandbox}
          />
          Require hardened sandboxes
        </label>
        <div className="grid gap-3 sm:grid-cols-2">
          {sandboxQuotaFields.map(({ name, label }) => (
            <TextField
              key={name}
              name={name}
              label={label}
              type="number"
              min={0}
              max={1_000_000}
              defaultValue={settings.sandboxConcurrency?.[name] ?? ''}
              placeholder="Inherited"
            />
          ))}
        </div>
        <RestrictList
          name="restrictRegistries"
          label="Limit custom image registries"
          enabled={settings.allowedImageRegistries !== undefined}
        >
          <TextField
            name="registries"
            label="Allowed registries"
            defaultValue={settings.allowedImageRegistries?.join(', ')}
            placeholder="Separate registry hosts with commas"
          />
        </RestrictList>
        <label className="flex items-center gap-2 text-ui">
          <input
            type="checkbox"
            name="blockBuilds"
            defaultChecked={settings.allowDockerfileBuilds === false}
          />
          Block Dockerfile builds
        </label>
        <SectionTitle>Artifacts</SectionTitle>
        <label className="flex min-h-10 items-center gap-2 text-ui">
          <input
            type="checkbox"
            name="blockAnonymousArtifacts"
            defaultChecked={settings.allowAnonymousArtifactLinks === false}
            disabled={!canEditAnonymousArtifacts}
          />
          Block anonymous artifact links
        </label>
      </fieldset>
      {error !== null && <FieldMessage>{error}</FieldMessage>}
      <Button type="submit" touchTarget disabled={pending}>
        {pending ? 'Saving…' : 'Save policies'}
      </Button>
    </form>
  );
}

/**
 * Where the settings that left this page are now.
 * @returns A list of links to their pages.
 */
function MovedSettings() {
  return (
    <section aria-label="Moved settings" className="flex flex-col gap-2">
      <SectionTitle>Moved settings</SectionTitle>
      <ul className="m-0 flex flex-col gap-1 pl-5 text-ink-2">
        {movedPolicySettings().map(({ path, page, names }) => (
          <li key={path}>
            {names.join(', ')}:{' '}
            <Link to={path} className="text-ink underline">
              {page}
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}

/**
 * Policy editor and the list of projects blocked from starting sessions.
 *
 * @remarks
 * Only the policy fields with no subject page yet are edited here; the
 * others moved to the page of their subject (Network, Source control,
 * Sandboxes for the size tiers),
 * listed under "Moved settings".
 * @param props - Organization scope and whether the caller can edit it.
 * @returns Policy settings contents.
 */
export function Policies({
  organizationId,
  canEdit,
}: {
  organizationId: string;
  canEdit: boolean;
}) {
  const client = useQueryClient();
  const { data: account } = useQuery(meQuery());
  const path = `/api/organizations/${organizationId}/policies`;
  const queryKey = ['policies', organizationId] as const;
  const query = useQuery({ queryKey, queryFn: () => apiJson('GET', path, PolicySettingsSchema) });
  const save = useMutation({
    // The route replaces the whole policy. The policy is read again right
    // before the write and only this form's fields are put on that copy, so
    // what another page saved since this one loaded (merge rules, network,
    // size tiers) is kept. Not atomic: a save in between the two requests
    // still loses; the page is temporary and the subject pages save through
    // narrow routes under the server's lock.
    mutationFn: async (own: OwnPolicyFields) => {
      const fresh = await apiJson('GET', path, PolicySettingsSchema);
      const policy = OrganizationPolicySchema.parse(withOwnPolicyFields(fresh.policy, own));
      return apiJson('PUT', path, PolicySettingsSchema, policy);
    },
    onSuccess: (settings) => {
      client.setQueryData<PolicySettings>(queryKey, settings);
      void client.invalidateQueries({ queryKey: ['policies'] });
      void client.invalidateQueries({ queryKey: sessionKeys.drivers });
    },
  });
  const settings = query.data;
  if (settings === undefined) {
    return query.isError ? (
      <FieldMessage>{errorMessage(query.error)}</FieldMessage>
    ) : (
      <p role="status" className="m-0 text-ink-2">
        Loading policies…
      </p>
    );
  }
  return (
    <>
      <section aria-label="Projects blocked by policy" className="flex flex-col gap-2">
        <SectionTitle first>Projects blocked by policy</SectionTitle>
        {settings.affectedProjects.length === 0 ? (
          <p className="m-0 text-ink-2">All project settings comply.</p>
        ) : (
          <ul className="m-0 flex flex-col gap-2 pl-5 text-ink-2">
            {settings.affectedProjects.map((project) => (
              <li key={project.id}>
                <span className="font-medium text-ink">{project.name}</span>
                <ul className="m-0 list-disc pl-5">
                  {project.violations.map(({ scope, field, policy, message }, index) => (
                    <li key={`${scope}-${field}-${policy}-${String(index)}`}>{message}</li>
                  ))}
                </ul>
              </li>
            ))}
          </ul>
        )}
      </section>
      {canEdit ? (
        <PolicyForm
          key={JSON.stringify(settings.policy)}
          settings={settings.policy}
          pending={save.isPending}
          canEditAnonymousArtifacts={account?.currentOrganization?.role === 'owner'}
          onSave={(own) => {
            save.mutate(own);
          }}
        />
      ) : (
        <details className="rounded-control border border-line p-3">
          <summary className="cursor-pointer">Organization policy</summary>
          <pre className="mb-0 overflow-auto text-meta">
            {JSON.stringify(settings.policy, null, 2)}
          </pre>
        </details>
      )}
      {save.isError && <FieldMessage>{errorMessage(save.error)}</FieldMessage>}
      {save.isSuccess && (
        <p role="status" className="m-0 text-ink-2">
          Policies saved.
        </p>
      )}
      <MovedSettings />
    </>
  );
}
