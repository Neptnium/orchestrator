import {
  MAX_APPROVALS_TO_MERGE,
  type MergeRules as MergeRuleFields,
  MergeRulesSchema,
  organizationMergeRulesPath,
  PolicySettingsSchema,
  type OrganizationPolicy,
  type PolicySettings,
  type TeamIdentity,
} from '@app/protocol';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { apiJson, errorMessage } from '../../lib/http';
import { Button } from '../../ui/Button';
import { Spinner } from '../../ui/Spinner';
import { TextField } from '../../ui/TextField';
import { adminMemberKeys, adminMembersApi } from '../admin-members/api';
import { SettingsGroup } from '../instance-settings/SettingsGroup';
import { useCurrentOrganization, useOrganizationAccess } from '../organizations/access';
import { FieldMessage } from '../project-settings/layout';

function organizationPoliciesPath(organizationId: string): string {
  return `/api/organizations/${organizationId}/policies`;
}

function readApprovals(data: FormData, name: string): number | undefined {
  const value = data.get(name);
  return typeof value === 'string' && value.trim() !== '' ? Number(value) : undefined;
}

/**
 * The merge fields of a policy as the form holds them.
 *
 * @param data - The form data.
 * @param teams - The organization's teams, or undefined while not loaded.
 * @param saved - The saved policy: the team numbers are kept while the teams are not loaded.
 * @returns The three merge fields; a field left blank or unchecked is absent.
 */
function mergeFields(
  data: FormData,
  teams: readonly TeamIdentity[] | undefined,
  saved: OrganizationPolicy,
): MergeRuleFields {
  const entries = (teams ?? []).flatMap((team) => {
    const approvals = readApprovals(data, `teamApprovals:${team.id}`);
    return approvals === undefined ? [] : [[team.id, approvals] as const];
  });
  return {
    requirePullRequestReview: data.has('requireReview') || undefined,
    approvalsToMerge: readApprovals(data, 'approvalsToMerge'),
    teamApprovalsToMerge:
      teams === undefined
        ? saved.teamApprovalsToMerge
        : entries.length === 0
          ? undefined
          : Object.fromEntries(entries),
  };
}

/**
 * The form of the merge rules: whether worker pull requests need a review
 * the host verifies, and how many approvals a merge from the app needs, for
 * the organization and for each team.
 *
 * @param props - Saved policy, teams, pending state and save handler.
 * @returns The form.
 */
function MergeRulesForm({
  policy,
  teams,
  pending,
  onSave,
}: {
  policy: OrganizationPolicy;
  teams: readonly TeamIdentity[] | undefined;
  pending: boolean;
  onSave: (fields: MergeRuleFields) => void;
}) {
  const bounds = { min: 0, max: MAX_APPROVALS_TO_MERGE, step: 1 };
  return (
    <form
      className="flex flex-col items-start gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        onSave(mergeFields(new FormData(event.currentTarget), teams, policy));
      }}
    >
      <fieldset disabled={pending} className="m-0 flex w-full flex-col gap-3 border-0 p-0">
        <label className="flex items-center gap-2 text-ui">
          <input
            type="checkbox"
            name="requireReview"
            defaultChecked={policy.requirePullRequestReview}
          />
          Require review before merging worker pull requests
        </label>
        <FieldMessage tone="note">
          The source control connection must verify required approvals on the project’s base branch.
        </FieldMessage>
        <TextField
          label="Approvals to merge"
          name="approvalsToMerge"
          type="number"
          inputMode="numeric"
          {...bounds}
          defaultValue={policy.approvalsToMerge ?? ''}
          placeholder="0"
          className="w-44"
        />
        <FieldMessage tone="note">
          Distinct approvals of a pull request’s latest commit that every merge from the app needs,
          from 0 to {MAX_APPROVALS_TO_MERGE}. Teams and projects can ask for more, never fewer.
        </FieldMessage>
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
                    defaultValue={policy.teamApprovalsToMerge?.[team.id] ?? ''}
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
      </fieldset>
      <Button type="submit" touchTarget disabled={pending}>
        {pending ? 'Saving…' : 'Save merge rules'}
      </Button>
    </form>
  );
}

/**
 * The merge rules of the organization, on the Source control page: the one
 * place they are set. They are three fields of the organization's policy.
 *
 * @remarks
 * A save sends these three fields only (`PUT …/merge-rules`): the server
 * replaces them in the stored policy and keeps the rest, so what another
 * page or administrator changed meanwhile (agents, sandboxes, network) is
 * never written back. Shown to those who may change the organization's
 * policy; nothing is rendered for the others.
 *
 * @returns The card, or nothing.
 */
export function MergeRules() {
  const organization = useCurrentOrganization();
  const access = useOrganizationAccess(undefined);
  const allowed = organization !== undefined && access('organization.policies.manage') === null;
  const organizationId = organization?.id ?? '';
  const client = useQueryClient();
  const path = organizationPoliciesPath(organizationId);
  const queryKey = ['policies', organizationId] as const;
  const [error, setError] = useState<string | null>(null);
  const query = useQuery({
    queryKey,
    queryFn: () => apiJson('GET', path, PolicySettingsSchema),
    enabled: allowed,
  });
  const teams = useQuery({
    queryKey: adminMemberKeys.teams(organizationId),
    queryFn: ({ signal }) => adminMembersApi.teams(organizationId, signal),
    enabled: allowed,
  });
  const save = useMutation({
    mutationFn: async (fields: MergeRuleFields) => {
      const parsed = MergeRulesSchema.safeParse(fields);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        throw new Error(`Check ${issue?.path.join('.') ?? 'the fields'}. ${issue?.message ?? ''}`);
      }
      return apiJson(
        'PUT',
        organizationMergeRulesPath(organizationId),
        PolicySettingsSchema,
        parsed.data,
      );
    },
    onMutate: () => {
      setError(null);
    },
    onSuccess: (settings) => {
      client.setQueryData<PolicySettings>(queryKey, settings);
      void client.invalidateQueries({ queryKey: ['policies'] });
    },
    onError: (failure) => {
      setError(errorMessage(failure));
    },
  });
  if (!allowed) return null;
  return (
    <SettingsGroup title="Merge rules" className="py-4">
      {query.data === undefined ? (
        query.isError ? (
          <FieldMessage>{errorMessage(query.error)}</FieldMessage>
        ) : (
          <div className="flex justify-center py-4">
            <Spinner size={18} tone="idle" label="Loading merge rules" />
          </div>
        )
      ) : (
        <div className="flex flex-col gap-3">
          <MergeRulesForm
            key={JSON.stringify([
              query.data.policy.requirePullRequestReview,
              query.data.policy.approvalsToMerge,
              query.data.policy.teamApprovalsToMerge,
            ])}
            policy={query.data.policy}
            teams={teams.data?.teams}
            pending={save.isPending}
            onSave={(fields) => {
              save.mutate(fields);
            }}
          />
          {error !== null && <FieldMessage>{error}</FieldMessage>}
          {save.isSuccess && error === null && (
            <p role="status" className="m-0 text-ink-2">
              Merge rules saved.
            </p>
          )}
        </div>
      )}
    </SettingsGroup>
  );
}
