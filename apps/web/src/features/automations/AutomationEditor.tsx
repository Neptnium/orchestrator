import {
  AGENT_DRIVER_LABELS,
  AutomationScheduleSchema,
  CreateAutomationRequestSchema,
  MAX_AUTOMATION_NAME_LENGTH,
  MAX_CRON_EXPRESSION_LENGTH,
  MAX_PROMPT_LENGTH,
  MAX_TIME_ZONE_LENGTH,
  projectRoleAgent,
  type AgentDriverId,
  type Automation,
  type AutomationSchedule,
  type Project,
  type SessionAgentChoice,
} from '@app/protocol';
import { useMutation, useQuery, type QueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState, type SubmitEvent } from 'react';
import { projectDriversQuery } from '../projects/queries';
import { Button } from '../../ui/Button';
import { Modal } from '../../ui/Modal';
import { SectionHeader } from '../../ui/SectionHeader';
import { SettingsRow } from '../../ui/SettingsRow';
import { Textarea } from '../../ui/Textarea';
import { TextField } from '../../ui/TextField';
import { ChoiceMenu, LoadError, Loading } from './PageLayout';
import { automationError, createAutomation, previewSchedule, updateAutomation } from './api';
import { scheduleTime } from './format';

function Preview({ schedule }: { schedule: AutomationSchedule }) {
  // Debounce valid input. A response for an older expression can only fill its own cache entry.
  const { cron, timeZone } = schedule;
  const [submitted, setSubmitted] = useState<AutomationSchedule | null>(null);
  useEffect(() => {
    const timer = setTimeout(() => {
      setSubmitted({ cron, timeZone });
    }, 300);
    return () => {
      clearTimeout(timer);
    };
  }, [cron, timeZone]);

  const settled = submitted?.cron === cron && submitted.timeZone === timeZone;
  const query = useQuery({
    queryKey: ['automation-preview', cron, timeZone],
    queryFn: () => previewSchedule({ schedule: { cron, timeZone }, count: 3 }),
    enabled: settled,
    retry: false,
  });

  return (
    <section>
      <SectionHeader title="Next runs" variant="settings" />
      {!settled || query.isPending ? (
        <Loading label="Previewing schedule" />
      ) : query.isError ? (
        <LoadError
          error={query.error}
          feature="Schedule previews"
          retry={() => void query.refetch()}
        />
      ) : query.data.nextRuns.length === 0 ? (
        <p className="text-secondary text-ink-3">No upcoming runs.</p>
      ) : (
        <ol className="mt-1 grid gap-1 text-secondary text-ink-2" aria-label="Next runs">
          {query.data.nextRuns.map((iso) => (
            <li key={iso}>
              <time dateTime={iso}>{scheduleTime(iso, schedule.timeZone)}</time>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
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

/**
 * Creates or edits a scheduled prompt, with live validation and scheduler preview.
 * @param props - Project, optional existing automation, query client, and close handler.
 * @returns The automation editor dialog.
 */
export function AutomationEditor({
  project,
  automation,
  client,
  onClose,
}: {
  project: Project;
  automation?: Automation;
  client: QueryClient;
  onClose: () => void;
}) {
  const [name, setName] = useState(automation?.name ?? '');
  const [prompt, setPrompt] = useState(automation?.prompt ?? '');
  const [cron, setCron] = useState(automation?.schedule.cron ?? '0 6 * * *');
  const [timeZone, setTimeZone] = useState(
    automation?.schedule.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
  );
  const [agent, setAgent] = useState<SessionAgentChoice>(automation?.agent ?? {});
  const nameInput = useRef<HTMLInputElement>(null);

  // The protocol schema calls parseCronExpression and cronMinIntervalMinutes.
  const schedule = AutomationScheduleSchema.safeParse({ cron, timeZone: timeZone.trim() });
  const issues = schedule.error?.issues ?? [];
  const stableCron = schedule.data?.cron;
  const stableZone = schedule.data?.timeZone;
  const save = useMutation({
    mutationFn: async () => {
      const request = CreateAutomationRequestSchema.parse({
        name,
        prompt,
        schedule: schedule.data,
        agent,
      });
      if (automation === undefined) return createAutomation(project.id, request);
      // The list switch owns enabled state. An edit does not write a stale copy back.
      return updateAutomation(automation.id, {
        name: request.name,
        prompt: request.prompt,
        schedule: request.schedule,
        agent: request.agent,
      });
    },
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: ['automations', project.id] });
      onClose();
    },
  });
  const canSave = schedule.success && name.trim() !== '' && prompt.trim() !== '';
  const submit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (canSave && !save.isPending) save.mutate();
  };

  return (
    <Modal
      open
      onClose={onClose}
      initialFocusRef={nameInput}
      dismissible={!save.isPending}
      title={automation === undefined ? 'New automation' : 'Edit automation'}
      className="max-w-[560px] mobile:[&_button[aria-label=Close]]:min-h-10"
    >
      <form className="grid grid-cols-[minmax(0,1fr)] gap-3" onSubmit={submit}>
        <TextField
          ref={nameInput}
          label="Name"
          value={name}
          onChange={(event) => {
            setName(event.target.value);
          }}
          maxLength={MAX_AUTOMATION_NAME_LENGTH}
          required
          className="mobile:[&_input]:h-10"
        />
        <Textarea
          label="Prompt"
          value={prompt}
          onChange={(event) => {
            setPrompt(event.target.value);
          }}
          maxLength={MAX_PROMPT_LENGTH}
          required
        />
        <TextField
          label="Schedule"
          value={cron}
          onChange={(event) => {
            setCron(event.target.value);
          }}
          maxLength={MAX_CRON_EXPRESSION_LENGTH}
          error={issues.find((issue) => issue.path[0] === 'cron')?.message}
          hint="Cron fields: minute, hour, day of month, month, day of week."
          spellCheck={false}
          required
          className="[&_input]:font-mono mobile:[&_input]:h-10"
        />
        <TextField
          label="Time zone"
          value={timeZone}
          onChange={(event) => {
            setTimeZone(event.target.value);
          }}
          maxLength={MAX_TIME_ZONE_LENGTH}
          error={issues.find((issue) => issue.path[0] === 'timeZone')?.message}
          placeholder="Europe/Paris"
          spellCheck={false}
          required
          className="mobile:[&_input]:h-10"
        />
        {stableCron !== undefined && stableZone !== undefined && (
          <Preview schedule={{ cron: stableCron, timeZone: stableZone }} />
        )}
        <AgentChoice project={project} agent={agent} onChange={setAgent} />
        {save.isError && (
          <p role="alert" className="text-secondary text-red">
            {automationError(save.error)}
          </p>
        )}
        <div className="mt-1 flex flex-wrap justify-end gap-2">
          <Button className="mobile:min-h-10" disabled={save.isPending} onClick={onClose}>
            Cancel
          </Button>
          <Button
            className="mobile:min-h-10"
            variant="primary"
            type="submit"
            disabled={!canSave || save.isPending}
          >
            {save.isPending
              ? 'Saving…'
              : automation === undefined
                ? 'Create automation'
                : 'Save changes'}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
