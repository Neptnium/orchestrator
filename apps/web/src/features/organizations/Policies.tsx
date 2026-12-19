import {
  AGENT_DRIVER_IDS,
  AGENT_DRIVER_LABELS,
  AgentExecutionModeSchema,
  APPROVAL_MODES,
  APPROVAL_MODE_INFO,
  isAllowed,
  MAX_APPROVALS_TO_MERGE,
  OrganizationPolicySchema,
  PolicySettingsSchema,
  type OrganizationPolicy,
  type PolicySettings,
  type SandboxResourceBounds,
  type TeamIdentity,
} from '@app/protocol';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type ReactNode } from 'react';
import { apiJson, errorMessage } from '../../lib/http';
import { Button } from '../../ui/Button';
import { TextField } from '../../ui/TextField';
import { Textarea } from '../../ui/Textarea';
import { adminMemberKeys, adminMembersApi } from '../admin-members/api';
import { meQuery } from '../auth/queries';
import { InstanceSettingsLayout } from '../instance-settings/InstanceSettingsLayout';
import { FieldMessage, SectionTitle } from '../project-settings/layout';
import { sessionKeys } from '../session/queries';
import { organizationActor } from './access';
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
 * "Approvals to merge": the organization's (or instance's) number, and at
 * organization scope one per team, which applies to the projects the team
 * is granted on. Every layer can only ask for more.
 *
 * @param props - Saved policy, scope and the organization's teams.
 * @returns The fields.
 */
function ApprovalsFields({
  settings,
  scope,
  teams,
}: {
  settings: OrganizationPolicy;
  scope: 'instance' | 'organization';
  teams: readonly TeamIdentity[] | undefined;
}) {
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
        from 0 to {MAX_APPROVALS_TO_MERGE}.{' '}
        {scope === 'instance'
          ? 'Organizations can ask for more, never fewer.'
          : 'Teams and projects can ask for more, never fewer.'}
      </FieldMessage>
      {scope === 'organization' && (
        <fieldset className="m-0 flex w-full flex-col gap-2 border-0 p-0">
          <legend className="mb-1 p-0 text-ui font-medium">Teams</legend>
          {teams === undefined ? (
            <p role="status" className="m-0 text-secondary text-ink-3">
              Loading teams…
            </p>
          ) : teams.length === 0 ? (
            <p className="m-0 text-secondary text-ink-3">This organization has no team yet.</p>
          ) : (
            <ul className="m-0 flex list-none flex-col gap-2 p-0">
              {teams.map((team) => (
                <li key={team.id} className="flex items-center justify-between gap-3">
                  <span className="clip text-ui text-ink-2">{team.name}</span>
                  <TextField
                    label={`Approvals to merge for ${team.name}`}
                    hideLabel
                    name={`teamApprovals:${team.id}`}
                    type="number"
                    inputMode="numeric"
                    {...bounds}
                    defaultValue={settings.teamApprovalsToMerge?.[team.id] ?? ''}
                    placeholder="Inherit"
                    className="w-28"
                  />
                </li>
              ))}
            </ul>
          )}
          <FieldMessage tone="note">
            A team’s number applies to the projects it is granted on. Leave it blank to inherit.
          </FieldMessage>
        </fieldset>
      )}
    </>
  );
}

function PolicyForm({
  settings,
  scope,
  bounds,
  pending,
  canEditAnonymousArtifacts,
  teams,
  onSave,
}: {
  settings: OrganizationPolicy;
  scope: 'instance' | 'organization';
  bounds: SandboxResourceBounds | undefined;
  pending: boolean;
  canEditAnonymousArtifacts: boolean;
  teams: readonly TeamIdentity[] | undefined;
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
          allowedAgentExecutionModes: data.has('restrictAgentExecution')
            ? data.getAll('agentExecutionMode')
            : undefined,
          allowedModels: data.has('restrictModels')
            ? Object.fromEntries(AGENT_DRIVER_IDS.map((driver) => [driver, readList(data, driver)]))
            : undefined,
          maxApprovalMode: data.get('maxApprovalMode') || undefined,
          requireRestrictedEgress: data.has('restrictEgress') || undefined,
          requireHardenedSandbox: data.has('requireHardenedSandbox') || undefined,
          allowedExtraHosts: data.has('restrictHosts') ? readList(data, 'hosts') : undefined,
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
          teamApprovalsToMerge:
            scope === 'organization'
              ? teamApprovals(data, teams, settings.teamApprovalsToMerge)
              : undefined,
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
          name="restrictAgentExecution"
          label="Limit agent execution modes"
          enabled={settings.allowedAgentExecutionModes !== undefined}
        >
          {AgentExecutionModeSchema.options.map((mode) => (
            <label key={mode} className="flex items-center gap-2 text-ui">
              <input
                type="checkbox"
                name="agentExecutionMode"
                value={mode}
                defaultChecked={settings.allowedAgentExecutionModes?.includes(mode)}
              />
              {mode === 'in_sandbox'
                ? 'In sandbox'
                : 'Agent host (experimental, not verified against the real agent)'}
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
        <PolicyResourceFields limits={settings.sandboxResources} scope={scope} bounds={bounds} />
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
        <RestrictList
          name="restrictHosts"
          label="Limit extra egress hosts"
          enabled={settings.allowedExtraHosts !== undefined}
        >
          <TextField
            name="hosts"
            label="Allowed host rules"
            defaultValue={settings.allowedExtraHosts?.join(', ')}
            placeholder="Separate host rules with commas"
          />
        </RestrictList>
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
          Require review before merging worker pull requests
        </label>
        <FieldMessage tone="note">
          The source control connection must verify required approvals on the project’s base branch.
        </FieldMessage>
        <ApprovalsFields settings={settings} scope={scope} teams={teams} />
      </fieldset>
      {error !== null && <FieldMessage>{error}</FieldMessage>}
      <Button type="submit" touchTarget disabled={pending}>
        {pending ? 'Saving…' : 'Save policies'}
      </Button>
    </form>
  );
}

/**
 * Reads the team layer: the teams with a number. Teams no longer listed
 * (deleted) are dropped from the saved policy. While the teams are not
 * loaded, the saved layer is kept as it is.
 *
 * @param data - The form data.
 * @param teams - The organization's teams, or undefined while not loaded.
 * @param saved - The saved team layer.
 * @returns The map, or undefined when no team has a number.
 */
function teamApprovals(
  data: FormData,
  teams: readonly TeamIdentity[] | undefined,
  saved: Record<string, number> | undefined,
): Record<string, number> | undefined {
  if (teams === undefined) return saved;
  const entries = teams.flatMap((team) => {
    const approvals = readApprovals(data, `teamApprovals:${team.id}`);
    return approvals === undefined ? [] : [[team.id, approvals] as const];
  });
  return entries.length === 0 ? undefined : Object.fromEntries(entries);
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
  organizationId: string | null;
  canEdit: boolean;
}) {
  const client = useQueryClient();
  const { data: account } = useQuery(meQuery());
  const path =
    organizationId === null
      ? '/api/settings/policy-defaults'
      : `/api/organizations/${organizationId}/policies`;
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
  const teams = useQuery({
    queryKey: adminMemberKeys.teams(organizationId ?? ''),
    queryFn: ({ signal }) => adminMembersApi.teams(organizationId ?? '', signal),
    enabled: organizationId !== null && canEdit,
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
      {Object.keys(settings.instanceDefaults).length > 0 && (
        <details className="rounded-control border border-line p-3">
          <summary className="cursor-pointer">Inherited instance defaults</summary>
          <pre className="mb-0 overflow-auto text-meta">
            {JSON.stringify(settings.instanceDefaults, null, 2)}
          </pre>
        </details>
      )}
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
          // Not keyed by the team list: its fields mount when it arrives, and
          // edits made meanwhile are kept.
          key={JSON.stringify(settings.policy)}
          settings={settings.policy}
          scope={organizationId === null ? 'instance' : 'organization'}
          bounds={settings.sandboxResourceBounds}
          pending={save.isPending}
          canEditAnonymousArtifacts={
            organizationId === null || account?.currentOrganization?.role === 'owner'
          }
          teams={organizationId === null ? undefined : teams.data?.teams}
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

/**
 * Instance administrator's policy defaults page.
 * @returns Shared settings page with the instance-wide policy editor.
 */
export function InstancePolicyDefaults() {
  const { data: me } = useQuery(meQuery());
  const actor = organizationActor(me, null);
  return (
    <InstanceSettingsLayout
      title="Policy defaults"
      groupTitle="Project policy"
      description="Set minimum requirements for every organization and project-less session."
    >
      {isAllowed(actor, 'instance.policies.read') ? (
        <Policies organizationId={null} canEdit={isAllowed(actor, 'instance.policies.manage')} />
      ) : (
        <FieldMessage>Only instance administrators can manage policy defaults.</FieldMessage>
      )}
    </InstanceSettingsLayout>
  );
}
