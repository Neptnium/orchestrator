import {
  AGENT_DRIVER_IDS,
  AGENT_DRIVER_LABELS,
  APPROVAL_MODES,
  APPROVAL_MODE_INFO,
  type AgentDriverId,
  type AgentRules,
  AgentRulesSchema,
  type ApprovalMode,
  organizationAgentRulesPath,
  type OrganizationPolicy,
  type PolicySettings,
  PolicySettingsSchema,
} from '@app/protocol';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useId, useState, type SubmitEvent } from 'react';
import { apiJson, errorMessage } from '../../lib/http';
import { Button } from '../../ui/Button';
import { Select } from '../../ui/Select';
import { SettingsRow } from '../../ui/SettingsRow';
import { Spinner } from '../../ui/Spinner';
import { TextField } from '../../ui/TextField';
import { Toggle } from '../../ui/Toggle';
import { SettingsGroup } from '../instance-settings/SettingsGroup';
import { policiesKey, policiesPath } from '../network-settings/ProjectRules';
import { useCurrentOrganization, useOrganizationAccess } from '../organizations/access';
import { sessionKeys } from '../session/queries';

/**
 * Splits a list of model IDs typed with commas.
 *
 * @param text - The field's text.
 * @returns The IDs, trimmed, without empty entries.
 */
function modelList(text: string): string[] {
  return text
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

/** The outcome of the last save. */
interface Feedback {
  error: boolean;
  message: string;
}

/** The form's state: what the three policy fields will be once saved. */
interface Draft {
  limitAgents: boolean;
  agents: ReadonlySet<AgentDriverId>;
  limitModels: boolean;
  models: Readonly<Record<AgentDriverId, string>>;
  maxApprovalMode: ApprovalMode | '';
}

/**
 * Reads the saved fields into the form's state.
 *
 * @param policy - The stored policy.
 * @returns The draft.
 */
function draftOf(policy: OrganizationPolicy): Draft {
  return {
    limitAgents: policy.allowedAgents !== undefined,
    agents: new Set(policy.allowedAgents ?? []),
    limitModels: policy.allowedModels !== undefined,
    models: Object.fromEntries(
      AGENT_DRIVER_IDS.map((driver) => [driver, policy.allowedModels?.[driver]?.join(', ') ?? '']),
    ) as Record<AgentDriverId, string>,
    maxApprovalMode: policy.maxApprovalMode ?? '',
  };
}

/**
 * Builds the three fields from the form, as the Policies page built them:
 * the checked agents in their usual order, a model list for every agent
 * (empty: that agent may run no model), no field for a limit turned off.
 *
 * @param draft - The form's state.
 * @returns What may run, before validation.
 */
function agentRulesOf(draft: Draft): AgentRules {
  return {
    allowedAgents: draft.limitAgents
      ? AGENT_DRIVER_IDS.filter((driver) => draft.agents.has(driver))
      : undefined,
    allowedModels: draft.limitModels
      ? Object.fromEntries(
          AGENT_DRIVER_IDS.map((driver) => [driver, modelList(draft.models[driver])]),
        )
      : undefined,
    maxApprovalMode: draft.maxApprovalMode === '' ? undefined : draft.maxApprovalMode,
  };
}

/**
 * The form of what may run, for a loaded policy.
 *
 * @param props - The organization, its policy settings, whether the caller
 *   may change them, and the outcome of the last save, kept by the parent
 *   because a save starts the form again.
 * @returns The card and its save button.
 */
function WhatMayRunForm({
  organizationId,
  settings,
  canEdit,
  feedback,
  setFeedback,
}: {
  organizationId: string;
  settings: PolicySettings;
  canEdit: boolean;
  feedback: Feedback | null;
  setFeedback: (feedback: Feedback | null) => void;
}) {
  const queryClient = useQueryClient();
  const agentsId = useId();
  const [draft, setDraft] = useState(() => draftOf(settings.policy));
  const save = useMutation({
    mutationFn: (rules: AgentRules) =>
      apiJson('PUT', organizationAgentRulesPath(organizationId), PolicySettingsSchema, rules),
    onSuccess: (saved) => {
      queryClient.setQueryData(policiesKey(organizationId), saved);
      void queryClient.invalidateQueries({ queryKey: ['policies'] });
      // Which agents and models the composer offers depends on these fields.
      void queryClient.invalidateQueries({ queryKey: sessionKeys.drivers });
      setFeedback({ error: false, message: 'Saved.' });
    },
    onError: (error) => {
      setFeedback({ error: true, message: errorMessage(error) });
    },
  });
  const update = (change: Partial<Draft>) => {
    setDraft((current) => ({ ...current, ...change }));
  };
  const submit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const parsed = AgentRulesSchema.safeParse(agentRulesOf(draft));
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      setFeedback({
        error: true,
        message: `Check ${issue?.path.join(' ') || 'the fields'}. ${issue?.message ?? ''}`,
      });
      return;
    }
    setFeedback(null);
    save.mutate(parsed.data);
  };
  const disabled = !canEdit || save.isPending;
  const blocked = settings.affectedProjects.length;

  return (
    <form onSubmit={submit} className="flex min-w-0 flex-col gap-3" aria-label="What may run">
      <SettingsGroup title="What may run">
        <SettingsRow
          label="Limit the agents"
          description="Off: every agent installed may run. On: only the agents checked here."
          control={({ labelId, descriptionId }) => (
            <Toggle
              checked={draft.limitAgents}
              onCheckedChange={(limitAgents) => {
                update({ limitAgents });
              }}
              aria-labelledby={labelId}
              aria-describedby={descriptionId}
              disabled={disabled}
              touchTarget
            />
          )}
        />
        {draft.limitAgents && (
          <fieldset
            aria-labelledby={agentsId}
            disabled={disabled}
            className="m-0 grid min-w-0 gap-x-4 gap-y-1 border-0 border-b border-line px-0 py-3 sm:grid-cols-2"
          >
            <legend id={agentsId} className="sr-only">
              Allowed agents
            </legend>
            {AGENT_DRIVER_IDS.map((driver) => (
              <label
                key={driver}
                className="flex min-h-8 items-center gap-2 text-ui text-ink mobile:min-h-10"
              >
                <input
                  type="checkbox"
                  className="accent-accent"
                  checked={draft.agents.has(driver)}
                  onChange={(event) => {
                    const agents = new Set(draft.agents);
                    if (event.target.checked) agents.add(driver);
                    else agents.delete(driver);
                    update({ agents });
                  }}
                />
                {AGENT_DRIVER_LABELS[driver]}
              </label>
            ))}
            {draft.agents.size === 0 && (
              <p className="m-0 text-secondary text-caution sm:col-span-2">
                No agent checked: no session can start.
              </p>
            )}
          </fieldset>
        )}
        <SettingsRow
          label="Limit the models"
          description="On: an agent runs only the models listed for it, and an agent with none listed runs no model."
          control={({ labelId, descriptionId }) => (
            <Toggle
              checked={draft.limitModels}
              onCheckedChange={(limitModels) => {
                update({ limitModels });
              }}
              aria-labelledby={labelId}
              aria-describedby={descriptionId}
              disabled={disabled}
              touchTarget
            />
          )}
        />
        {draft.limitModels && (
          <div className="grid min-w-0 gap-3 border-b border-line py-3 sm:grid-cols-2">
            {AGENT_DRIVER_IDS.map((driver) => (
              <TextField
                key={driver}
                label={`${AGENT_DRIVER_LABELS[driver]} models`}
                value={draft.models[driver]}
                onChange={(event) => {
                  update({ models: { ...draft.models, [driver]: event.target.value } });
                }}
                placeholder="Model IDs, separated by commas"
                spellCheck={false}
                autoComplete="off"
                disabled={disabled}
              />
            ))}
          </div>
        )}
        <SettingsRow
          label="Maximum approval mode"
          description="The most a session may approve on its own. A project or session asking for more is refused."
          control={({ labelId, descriptionId }) => (
            <Select
              aria-labelledby={labelId}
              aria-describedby={descriptionId}
              value={draft.maxApprovalMode}
              onChange={(event) => {
                update({ maxApprovalMode: event.target.value as ApprovalMode | '' });
              }}
              disabled={disabled}
              wrapperClassName="w-40"
            >
              <option value="">No limit</option>
              {APPROVAL_MODES.map((mode) => (
                <option key={mode} value={mode}>
                  {APPROVAL_MODE_INFO[mode].label}
                </option>
              ))}
            </Select>
          )}
        />
      </SettingsGroup>
      {blocked > 0 && (
        <p className="m-0 text-secondary text-caution">
          {blocked === 1 ? '1 project does' : `${String(blocked)} projects do`} not follow the
          organization&rsquo;s policy: their new sessions are refused.
        </p>
      )}
      {canEdit ? (
        <div className="flex flex-wrap items-center gap-3">
          <Button type="submit" variant="primary" disabled={save.isPending} touchTarget>
            {save.isPending ? 'Saving…' : 'Save what may run'}
          </Button>
          {feedback !== null && (
            <p
              role={feedback.error ? 'alert' : 'status'}
              className={feedback.error ? 'm-0 text-red' : 'm-0 text-ink-2'}
            >
              {feedback.message}
            </p>
          )}
        </div>
      ) : (
        <p className="m-0 text-secondary text-ink-3">
          An organization administrator can change what may run.
        </p>
      )}
    </form>
  );
}

/**
 * The "What may run" card of Settings › Agents and models: the agents and
 * models the organization's sessions may use, and the most permissive
 * approval mode. Three fields of the organization's policy.
 *
 * @remarks
 * A save sends these three fields only (`PUT …/policies/agents`): the
 * server replaces them in the stored policy and keeps the rest, so what
 * another page changed meanwhile is never written back. Shown to those who
 * could open the Policies page (organization administrators) and to those
 * who may change the policy; editable by the latter only.
 *
 * @returns The card, its loading or error state, or nothing.
 */
export function WhatMayRun() {
  const organization = useCurrentOrganization();
  const access = useOrganizationAccess(undefined);
  const canEdit = organization != null && access('organization.policies.manage') === null;
  const visible = canEdit || (organization != null && access('members.manage') === null);
  const organizationId = organization?.id ?? '';
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const policies = useQuery({
    queryKey: policiesKey(organizationId),
    queryFn: ({ signal }) =>
      apiJson('GET', policiesPath(organizationId), PolicySettingsSchema, undefined, signal),
    enabled: visible,
  });
  if (!visible) return null;
  if (policies.data === undefined) {
    return policies.isError ? (
      <div className="flex flex-col items-start gap-2 rounded-card border border-line px-4 py-4">
        <p role="alert" className="m-0 text-ink-2">
          Could not load what may run: {errorMessage(policies.error)}
        </p>
        <Button
          icon="refresh"
          disabled={policies.isFetching}
          onClick={() => {
            void policies.refetch();
          }}
          className="mobile:h-10"
        >
          Retry
        </Button>
      </div>
    ) : (
      <div className="flex justify-center py-8">
        <Spinner size={18} tone="idle" label="Loading what may run" />
      </div>
    );
  }
  const { allowedAgents, allowedModels, maxApprovalMode } = policies.data.policy;
  return (
    <WhatMayRunForm
      // Only a change of the fields it edits starts the form again: a refresh
      // that changes other policy fields keeps an unsaved draft.
      key={JSON.stringify([organizationId, allowedAgents, allowedModels, maxApprovalMode])}
      organizationId={organizationId}
      settings={policies.data}
      canEdit={canEdit}
      feedback={feedback}
      setFeedback={setFeedback}
    />
  );
}
