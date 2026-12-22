import {
  MAX_APPROVALS_TO_MERGE,
  type MergeRules as MergeRuleFields,
  MergeRulesSchema,
  organizationMergeRulesPath,
  PolicySettingsSchema,
  type OrganizationPolicy,
  type PolicySettings,
} from '@app/protocol';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { apiJson, errorMessage } from '../../lib/http';
import { Button } from '../../ui/Button';
import { Spinner } from '../../ui/Spinner';
import { TextField } from '../../ui/TextField';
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
 * @returns The two merge fields; a field left blank or unchecked is absent.
 */
function mergeFields(data: FormData): MergeRuleFields {
  return {
    requirePullRequestReview: data.has('requireReview') || undefined,
    approvalsToMerge: readApprovals(data, 'approvalsToMerge'),
  };
}

/**
 * The form of the merge rules: whether worker pull requests need a review
 * the host verifies, and how many approvals a merge from the app needs in
 * the organization. A project can ask for more in its own settings.
 *
 * @param props - Saved policy, pending state and save handler.
 * @returns The form.
 */
function MergeRulesForm({
  policy,
  pending,
  onSave,
}: {
  policy: OrganizationPolicy;
  pending: boolean;
  onSave: (fields: MergeRuleFields) => void;
}) {
  const bounds = { min: 0, max: MAX_APPROVALS_TO_MERGE, step: 1 };
  return (
    <form
      className="flex flex-col items-start gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        onSave(mergeFields(new FormData(event.currentTarget)));
      }}
    >
      <fieldset disabled={pending} className="m-0 flex w-full flex-col gap-3 border-0 p-0">
        <label className="flex items-center gap-2 text-ui">
          <input
            type="checkbox"
            name="requireReview"
            defaultChecked={policy.requirePullRequestReview}
          />
          Require the git host to enforce review on the base branch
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
          from 0 to {MAX_APPROVALS_TO_MERGE}. A project can ask for more, never fewer.
        </FieldMessage>
      </fieldset>
      <Button type="submit" touchTarget disabled={pending}>
        {pending ? 'Saving…' : 'Save merge rules'}
      </Button>
    </form>
  );
}

/**
 * The merge rules of the organization, on the Source control page: the one
 * place they are set. They are two fields of the organization's policy.
 *
 * @remarks
 * A save sends these two fields only (`PUT …/merge-rules`): the server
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
            ])}
            policy={query.data.policy}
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
