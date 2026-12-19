import {
  AGENT_DRIVER_LABELS,
  CreateTaskSyncRuleSchema,
  DEFAULT_TASK_SYNC_POLL_MINUTES,
  MAX_TASK_SYNC_INSTRUCTIONS_LENGTH,
  MAX_TASK_SYNC_POLL_MINUTES,
  MAX_TASK_SYNC_RULE_NAME_LENGTH,
  MIN_TASK_SYNC_POLL_MINUTES,
  projectRoleAgent,
  type AgentDriverId,
  type IssueTrackerKind,
  type Project,
  type SessionAgentChoice,
  type TaskSyncRule,
} from '@app/protocol';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useId, useRef, useState, type SubmitEvent } from 'react';
import { errorMessage } from '../../lib/http';
import { Button } from '../../ui/Button';
import { Modal } from '../../ui/Modal';
import { SettingsRow } from '../../ui/SettingsRow';
import { TextField } from '../../ui/TextField';
import { Textarea } from '../../ui/Textarea';
import { Toggle } from '../../ui/Toggle';
import { AccountPicker } from '../agent-accounts/AccountPicker';
import { ChoiceMenu, LoadError, Loading } from '../automations/PageLayout';
import { projectDriversQuery } from '../projects/queries';
import { createTaskSyncRule, taskSyncKey, updateTaskSyncRule } from './api';

/** Props of {@link RuleEditor}. */
export interface RuleEditorProps {
  /** Project of the rule. */
  project: Project;
  /** The project's tracker, for the done-status field. */
  tracker: IssueTrackerKind;
  /** The rule to edit, or undefined for a new one. */
  rule?: TaskSyncRule;
  /** Closes the dialog. */
  onClose: () => void;
}

function AgentChoice({
  project,
  agent,
  onChange,
}: {
  project: Project;
  agent: SessionAgentChoice;
  onChange: (choice: SessionAgentChoice) => void;
}) {
  const drivers = useQuery(projectDriversQuery());
  const worker = projectRoleAgent(project.settings, 'worker');
  const label = `Project worker agent (${AGENT_DRIVER_LABELS[worker.driver]})`;
  const choices = (drivers.data ?? []).map(({ id, available }) => ({
    value: id,
    label: AGENT_DRIVER_LABELS[id],
    disabled: !available,
  }));
  if (agent.driver !== undefined && !choices.some(({ value }) => value === agent.driver)) {
    choices.push({ value: agent.driver, label: AGENT_DRIVER_LABELS[agent.driver], disabled: true });
  }
  return (
    <>
      <SettingsRow
        label="Agent"
        className="mobile:flex-col mobile:items-start mobile:gap-2 [&>div:last-child]:min-w-0 [&>div:last-child]:shrink mobile:[&>div:last-child]:ml-0 mobile:[&>div:last-child]:w-full"
        control={() => (
          <ChoiceMenu<AgentDriverId | 'project'>
            label="Agent"
            value={agent.driver ?? 'project'}
            items={[{ value: 'project', label }, ...choices]}
            onSelect={(value) => {
              if (value === 'project') onChange({});
              else if (value !== agent.driver)
                onChange({ driver: value, approvalMode: agent.approvalMode });
            }}
          />
        )}
      />
      <AccountPicker
        driver={agent.driver ?? worker.driver}
        model={
          agent.model ??
          (agent.driver === undefined || agent.driver === worker.driver ? worker.model : null)
        }
        organizationId={project.organizationId}
        value={agent.accountId}
        onChange={(accountId) => {
          onChange({ ...agent, accountId });
        }}
      />
      {drivers.isPending && <Loading label="Loading agents" />}
      {drivers.isError && (
        <LoadError
          error={drivers.error}
          feature="Agent choices"
          retry={() => void drivers.refetch()}
        />
      )}
    </>
  );
}

function SwitchRow({
  label,
  hint,
  checked,
  disabled,
  onChange,
}: {
  label: string;
  hint: string;
  checked: boolean;
  disabled: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <SettingsRow
      label={label}
      description={hint}
      control={({ labelId, descriptionId }) => (
        <Toggle
          aria-labelledby={labelId}
          aria-describedby={descriptionId}
          checked={checked}
          onCheckedChange={onChange}
          disabled={disabled}
          touchTarget
        />
      )}
    />
  );
}

/**
 * Creates or edits a Task Sync rule: the label (and optional assignee) that
 * picks issues, the agent and instructions of their sessions, and what is
 * written back on the issue.
 *
 * @param props - Project, tracker, rule to edit and close handler.
 * @returns The dialog.
 */
export function RuleEditor({ project, tracker, rule, onClose }: RuleEditorProps) {
  const client = useQueryClient();
  const nameInput = useRef<HTMLInputElement>(null);
  const instructionsHint = useId();
  const [name, setName] = useState(rule?.name ?? '');
  const [label, setLabel] = useState(rule?.label ?? '');
  const [assignee, setAssignee] = useState(rule?.assignee ?? '');
  const [instructions, setInstructions] = useState(rule?.instructions ?? '');
  const [pollMinutes, setPollMinutes] = useState(
    String(rule?.pollMinutes ?? DEFAULT_TASK_SYNC_POLL_MINUTES),
  );
  const [agent, setAgent] = useState<SessionAgentChoice>(rule?.agent ?? {});
  const [enabled, setEnabled] = useState(rule?.enabled ?? true);
  const [commentOnStart, setCommentOnStart] = useState(rule?.writeBack.commentOnStart ?? true);
  const [commentOnPullRequest, setCommentOnPullRequest] = useState(
    rule?.writeBack.commentOnPullRequest ?? true,
  );
  const [closeOnMerge, setCloseOnMerge] = useState(rule?.writeBack.closeOnMerge ?? false);
  const [doneStatus, setDoneStatus] = useState(rule?.writeBack.doneStatus ?? '');

  const draft = CreateTaskSyncRuleSchema.safeParse({
    name,
    enabled,
    label,
    assignee: assignee.trim() === '' ? null : assignee,
    agent,
    instructions,
    pollMinutes: Number(pollMinutes),
    writeBack: {
      commentOnStart,
      commentOnPullRequest,
      closeOnMerge,
      doneStatus: tracker === 'github' || doneStatus.trim() === '' ? null : doneStatus,
    },
  });
  const issues = draft.success ? [] : draft.error.issues;
  const fieldError = (field: string) =>
    issues.find(({ path }) => path[0] === field)?.message ?? null;
  const labelError = label.trim() === '' ? null : fieldError('label');
  const pollError = fieldError('pollMinutes')
    ? `Between ${String(MIN_TASK_SYNC_POLL_MINUTES)} and ${String(MAX_TASK_SYNC_POLL_MINUTES)} minutes`
    : null;

  const save = useMutation({
    mutationFn: () => {
      if (!draft.success) throw new Error('The rule is not complete');
      return rule === undefined
        ? createTaskSyncRule(project.id, draft.data)
        : updateTaskSyncRule(project.id, rule.id, draft.data);
    },
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: taskSyncKey(project.id) });
      onClose();
    },
  });
  const submit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (draft.success && !save.isPending) save.mutate();
  };
  const busy = save.isPending;

  return (
    <Modal
      open
      onClose={onClose}
      initialFocusRef={nameInput}
      dismissible={!busy}
      title={rule === undefined ? 'New rule' : 'Edit rule'}
      className="max-w-[560px] mobile:[&_button[aria-label=Close]]:min-h-10"
    >
      <form className="grid grid-cols-[minmax(0,1fr)] gap-3" onSubmit={submit}>
        <TextField
          ref={nameInput}
          label="Name"
          value={name}
          maxLength={MAX_TASK_SYNC_RULE_NAME_LENGTH}
          disabled={busy}
          onChange={(event) => {
            setName(event.target.value);
          }}
        />
        <div className="grid grid-cols-2 gap-3 mobile:grid-cols-1">
          <TextField
            label="Label"
            hint="Issues with this label become tasks"
            value={label}
            error={labelError}
            disabled={busy}
            onChange={(event) => {
              setLabel(event.target.value);
            }}
          />
          <TextField
            label="Assignee (optional)"
            hint="Login or name; any assignee when empty"
            value={assignee}
            disabled={busy}
            onChange={(event) => {
              setAssignee(event.target.value);
            }}
          />
        </div>
        <Textarea
          label="Instructions"
          aria-describedby={instructionsHint}
          rows={4}
          maxLength={MAX_TASK_SYNC_INSTRUCTIONS_LENGTH}
          value={instructions}
          disabled={busy}
          onChange={(event) => {
            setInstructions(event.target.value);
          }}
        />
        <p id={instructionsHint} className="-mt-2 text-meta text-ink-3">
          Placed above the issue in the agent’s first prompt. The issue’s text follows as quoted,
          untrusted data. You can use {'{{issue.key}}'}, {'{{issue.title}}'} and {'{{issue.url}}'}.
        </p>
        <AgentChoice project={project} agent={agent} onChange={setAgent} />
        <TextField
          label="Check every (minutes)"
          inputMode="numeric"
          hint={
            tracker === 'github'
              ? 'GitHub webhooks also check at once when an issue is opened or labelled'
              : 'How often the tracker is read'
          }
          value={pollMinutes}
          error={pollError}
          disabled={busy}
          onChange={(event) => {
            setPollMinutes(event.target.value);
          }}
        />
        <fieldset className="grid gap-1">
          <legend className="mb-1 text-secondary font-medium text-ink-2">On the issue</legend>
          <SwitchRow
            label="Comment when work starts"
            hint="Posts the session link"
            checked={commentOnStart}
            disabled={busy}
            onChange={setCommentOnStart}
          />
          <SwitchRow
            label="Comment with the pull request"
            hint="Keeps one comment with its link and status"
            checked={commentOnPullRequest}
            disabled={busy}
            onChange={setCommentOnPullRequest}
          />
          <SwitchRow
            label={tracker === 'github' ? 'Close when merged' : 'Move when merged'}
            hint={
              tracker === 'github'
                ? 'Closes the issue once its pull request merges'
                : 'Moves the issue to the done status once its pull request merges'
            }
            checked={closeOnMerge}
            disabled={busy}
            onChange={setCloseOnMerge}
          />
          {closeOnMerge && tracker !== 'github' && (
            <TextField
              label="Done status (optional)"
              hint="The tracker's first done status when empty"
              value={doneStatus}
              disabled={busy}
              onChange={(event) => {
                setDoneStatus(event.target.value);
              }}
            />
          )}
        </fieldset>
        <SwitchRow
          label="Enabled"
          hint="A paused rule takes no new issues"
          checked={enabled}
          disabled={busy}
          onChange={setEnabled}
        />
        {save.isError && (
          <p role="alert" className="text-secondary text-red">
            {errorMessage(save.error)}
          </p>
        )}
        <div className="mt-1 flex flex-wrap justify-end gap-2">
          <Button className="mobile:min-h-10" disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          <Button
            className="mobile:min-h-10"
            variant="primary"
            type="submit"
            disabled={!draft.success || busy}
          >
            {busy ? 'Saving…' : rule === undefined ? 'Create rule' : 'Save changes'}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
