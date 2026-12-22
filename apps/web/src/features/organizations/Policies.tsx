import {
  AGENT_DRIVER_IDS,
  AGENT_DRIVER_LABELS,
  APPROVAL_MODES,
  APPROVAL_MODE_INFO,
  MAX_APPROVALS_TO_MERGE,
  OrganizationPolicySchema,
  PolicySettingsSchema,
  projectsCanAddHosts,
  type OrganizationPolicy,
  type PolicySettings,
  type SandboxResourceBounds,
} from '@app/protocol';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type ReactNode } from 'react';
import { apiJson, errorMessage } from '../../lib/http';
import { Button } from '../../ui/Button';
import { TextField } from '../../ui/TextField';
import { Textarea } from '../../ui/Textarea';
import { meQuery } from '../auth/queries';
import { FieldMessage, SectionTitle } from '../project-settings/layout';
import { sessionKeys } from '../session/queries';
import { PolicyResourceFields, readResourceFields } from './PolicyResourceFields';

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

/**
 * Reads an approvals field: blank is no number (the layer adds nothing).
 *
 * @param data - The form data.
 * @param name - The field.
 * @returns The number, or undefined when blank.
 */
function readApprovals(data: FormData, name: string): number | undefined {
  const value = data.get(name);
  return typeof value === 'string' && value.trim() !== '' ? Number(value) : undefined;
}

/**
 * "Approvals to merge": the organization's number. A project can only ask
 * for more, in its own settings.
 *
 * @param props - Saved policy.
 * @returns The field.
 */
function ApprovalsFields({ settings }: { settings: OrganizationPolicy }) {
  const bounds = { min: 0, max: MAX_APPROVALS_TO_MERGE, step: 1 };
  return (
    <>
      <TextField
        label="Approvals to merge"
        name="approvalsToMerge"
        type="number"
        inputMode="numeric"
        {...bounds}
        defaultValue={settings.approvalsToMerge ?? ''}
        placeholder="0"
        className="w-44"
      />
      <FieldMessage tone="note">
        Distinct approvals of a pull request’s latest commit that every merge from the app needs,
        from 0 to {MAX_APPROVALS_TO_MERGE}. A project can ask for more, never fewer.
      </FieldMessage>
    </>
  );
}

function PolicyForm({
  settings,
  bounds,
  pending,
  canEditAnonymousArtifacts,
  onSave,
}: {
  settings: OrganizationPolicy;
  bounds: SandboxResourceBounds | undefined;
  pending: boolean;
  canEditAnonymousArtifacts: boolean;
  onSave: (policy: OrganizationPolicy) => void;
}) {
  const [error, setError] = useState<string | null>(null);
  return (
    <form
      className="flex flex-col items-start gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        const data = new FormData(event.currentTarget);
        const resources = readResourceFields(data);
        const sandboxConcurrency = Object.fromEntries(
          sandboxQuotaFields.flatMap(({ name }) => {
            const value = data.get(name);
            return typeof value === 'string' && value !== '' ? [[name, Number(value)]] : [];
          }),
        );
        let allowedMcpServers: unknown;
        if (data.has('restrictMcp')) {
          const value = data.get('mcpServers');
          try {
            allowedMcpServers = JSON.parse(typeof value === 'string' ? value : '') as unknown;
          } catch {
            setError('Enter the allowed MCP declarations as a JSON array.');
            return;
          }
        }
        const parsed = OrganizationPolicySchema.safeParse({
          allowedAgents: data.has('restrictAgents') ? data.getAll('agent') : undefined,
          allowedModels: data.has('restrictModels')
            ? Object.fromEntries(AGENT_DRIVER_IDS.map((driver) => [driver, readList(data, driver)]))
            : undefined,
          maxApprovalMode: data.get('maxApprovalMode') || undefined,
          requireRestrictedEgress: data.has('restrictEgress') || undefined,
          requireHardenedSandbox: data.has('requireHardenedSandbox') || undefined,
          allowedExtraHosts: data.has('projectHosts') ? undefined : [],
          sandboxResources: Object.keys(resources).length === 0 ? undefined : resources,
          sandboxConcurrency:
            Object.keys(sandboxConcurrency).length === 0 ? undefined : sandboxConcurrency,
          allowedImageRegistries: data.has('restrictRegistries')
            ? readList(data, 'registries')
            : undefined,
          allowDockerfileBuilds: data.has('blockBuilds') ? false : undefined,
          allowAnonymousArtifactLinks: data.has('blockAnonymousArtifacts') ? false : undefined,
          requirePullRequestReview: data.has('requireReview') || undefined,
          allowedMcpServers,
          approvalsToMerge: readApprovals(data, 'approvalsToMerge'),
        });
        if (!parsed.success) {
          const issue = parsed.error.issues[0];
          const field = issue?.path.join('.') ?? '';
          setError(
            field === '' ? 'Check the policy fields.' : `Check ${field}. ${issue?.message ?? ''}`,
          );
          return;
        }
        setError(null);
        onSave(parsed.data);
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
        <SectionTitle>Sandbox resources</SectionTitle>
        <PolicyResourceFields
          limits={settings.sandboxResources}
          scope="organization"
          bounds={bounds}
        />
        <SectionTitle>Network and sandbox</SectionTitle>
        <label className="flex items-center gap-2 text-ui">
          <input
            type="checkbox"
            name="restrictEgress"
            defaultChecked={settings.requireRestrictedEgress}
          />
          Require restricted egress
        </label>
        <label className="flex items-center gap-2 text-ui">
          <input
            type="checkbox"
            name="requireHardenedSandbox"
            defaultChecked={settings.requireHardenedSandbox}
          />
          Require hardened sandboxes
        </label>
        <label className="flex items-center gap-2 text-ui">
          <input
            type="checkbox"
            name="projectHosts"
            defaultChecked={projectsCanAddHosts(settings)}
          />
          Projects can add their own hosts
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
        <label className="flex min-h-10 items-center gap-2 text-ui">
          <input
            type="checkbox"
            name="blockAnonymousArtifacts"
            defaultChecked={settings.allowAnonymousArtifactLinks === false}
            disabled={!canEditAnonymousArtifacts}
          />
          Block anonymous artifact links
        </label>
        <SectionTitle>MCP servers</SectionTitle>
        <RestrictList
          name="restrictMcp"
          label="Limit the allowed MCP servers"
          enabled={settings.allowedMcpServers !== undefined}
        >
          <Textarea
            name="mcpServers"
            label="Allowed MCP declarations (JSON)"
            defaultValue={JSON.stringify(settings.allowedMcpServers ?? [], null, 2)}
            rows={5}
            spellCheck={false}
          />
          <FieldMessage tone="note">
            Copy full declarations from project MCP settings. An empty array disallows every
            declaration.
          </FieldMessage>
        </RestrictList>
        <SectionTitle>Pull requests</SectionTitle>
        <label className="flex items-center gap-2 text-ui">
          <input
            type="checkbox"
            name="requireReview"
            defaultChecked={settings.requirePullRequestReview}
          />
          Require the git host to enforce review on the base branch
        </label>
        <FieldMessage tone="note">
          The source control connection must verify required approvals on the project’s base branch.
        </FieldMessage>
        <ApprovalsFields settings={settings} />
      </fieldset>
      {error !== null && <FieldMessage>{error}</FieldMessage>}
      <Button type="submit" touchTarget disabled={pending}>
        {pending ? 'Saving…' : 'Save policies'}
      </Button>
    </form>
  );
}

/**
 * Policy editor and the list of projects blocked from starting sessions.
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
    mutationFn: (policy: OrganizationPolicy) => apiJson('PUT', path, PolicySettingsSchema, policy),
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
          bounds={settings.sandboxResourceBounds}
          pending={save.isPending}
          canEditAnonymousArtifacts={account?.currentOrganization?.role === 'owner'}
          onSave={(policy) => {
            save.mutate(policy);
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
    </>
  );
}
