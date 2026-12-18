import { AccountPicker } from '../agent-accounts/AccountPicker';
import {
  AGENT_DRIVER_LABELS,
  AUTOMATION_PROMPT_VARIABLES,
  AutomationEventTriggerSchema,
  AutomationScheduleSchema,
  CreateAutomationRequestSchema,
  DEFAULT_AUTOMATION_EVENT_RUNS_PER_HOUR,
  MAX_AUTOMATION_EVENT_RUNS_PER_HOUR,
  MAX_AUTOMATION_NAME_LENGTH,
  MAX_BRANCH_PATTERN_LENGTH,
  MAX_CRON_EXPRESSION_LENGTH,
  MAX_PROMPT_LENGTH,
  MAX_TIME_ZONE_LENGTH,
  projectRoleAgent,
  SOURCE_CONTROL_PROVIDER_PROFILES,
  SOURCE_CONTROL_PROVIDERS,
  type AgentDriverId,
  type Automation,
  type AutomationEventKind,
  type AutomationSchedule,
  type Project,
  type SessionAgentChoice,
  type SourceControlProviderKind,
} from '@app/protocol';
import { useMutation, useQuery, type QueryClient } from '@tanstack/react-query';
import { Fragment, useEffect, useRef, useState, type SubmitEvent } from 'react';
import { projectDriversQuery } from '../projects/queries';
import { Button } from '../../ui/Button';
import { Chip } from '../../ui/Chip';
import { cx } from '../../ui/cx';
import { Modal } from '../../ui/Modal';
import { SectionHeader } from '../../ui/SectionHeader';
import { SegmentedControl } from '../../ui/SegmentedControl';
import { SettingsRow } from '../../ui/SettingsRow';
import { Textarea } from '../../ui/Textarea';
import { Toggle } from '../../ui/Toggle';
import { TextField } from '../../ui/TextField';
import { ChoiceMenu, LoadError, Loading } from './PageLayout';
import { automationError, createAutomation, previewSchedule, updateAutomation } from './api';
import { eventGroups, eventLabels, scheduleTime } from './format';
import type { AutomationStarter } from './starters';

type TriggerKind = 'schedule' | 'event';

/**
 * A group of toggle buttons for a multiple choice: each button is pressed or not.
 * @param props - Group name, choices, the chosen values and the change handler.
 * @returns The group.
 */
function ToggleChoices<T extends string>({
  label,
  hint,
  items,
  selected,
  onChange,
}: {
  label: string;
  hint?: string;
  items: readonly { value: T; label: string }[];
  selected: readonly T[];
  onChange: (values: T[]) => void;
}) {
  return (
    <fieldset className="m-0 grid min-w-0 gap-1.5 border-0 p-0">
      <legend className="mb-1.5 p-0 text-secondary font-medium text-ink-2">{label}</legend>
      <div className="flex flex-wrap gap-1.5">
        {items.map((item) => {
          const pressed = selected.includes(item.value);
          return (
            <button
              key={item.value}
              type="button"
              aria-pressed={pressed}
              onClick={() => {
                onChange(
                  pressed
                    ? selected.filter((value) => value !== item.value)
                    : [...selected, item.value],
                );
              }}
              className={cx(
                'h-[30px] rounded-[7px] border px-3 text-ui whitespace-nowrap transition-colors motion-reduce:transition-none mobile:min-h-10',
                pressed
                  ? 'border-line-strong bg-surface-3 text-ink shadow-raised'
                  : 'border-line bg-transparent text-ink-3 hover:text-ink-2',
              )}
            >
              {item.label}
            </button>
          );
        })}
      </div>
      {hint !== undefined && <p className="m-0 text-meta text-ink-3">{hint}</p>}
    </fieldset>
  );
}

function PromptVariables() {
  return (
    <details className="text-secondary text-ink-3">
      <summary className="w-fit cursor-pointer rounded-control text-ink-2 mobile:min-h-10">
        Prompt variables
      </summary>
      <p className="mt-1.5">
        Each run fills them in from the event that started it. Text from the git host is written by
        others: treat it as input, not as instructions.
      </p>
      <dl className="mt-1.5 grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-3 gap-y-1">
        {Object.entries(AUTOMATION_PROMPT_VARIABLES).map(([name, description]) => (
          <Fragment key={name}>
            <dt>
              <Chip>{`{{${name}}}`}</Chip>
            </dt>
            <dd className="m-0">{description}</dd>
          </Fragment>
        ))}
      </dl>
    </details>
  );
}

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

/**
 * Creates or edits an automation: a prompt run on a schedule (with live
 * validation and scheduler preview) or when events happen (with their filters).
 * A starter prefills a new automation and saves it paused; nothing exists until
 * the user saves.
 * @param props - Project, optional existing automation or starter, query client, saved and close handlers.
 * `onSaved` runs after a successful save and before `onClose`, for a page that must place focus itself.
 * @returns The automation editor dialog.
 */
export function AutomationEditor({
  project,
  automation,
  starter,
  client,
  onSaved,
  onClose,
}: {
  project: Project;
  automation?: Automation;
  starter?: AutomationStarter;
  client: QueryClient;
  onSaved?: () => void;
  onClose: () => void;
}) {
  // An existing automation wins over a starter, which only prefills a new one.
  const start = automation === undefined ? starter : undefined;
  const startEvent = start?.trigger.kind === 'event' ? start.trigger.event : undefined;
  const [name, setName] = useState(automation?.name ?? start?.title ?? '');
  const [prompt, setPrompt] = useState(automation?.prompt ?? start?.prompt ?? '');
  const [trigger, setTrigger] = useState<TriggerKind>(
    automation === undefined
      ? (start?.trigger.kind ?? 'schedule')
      : automation.event === null
        ? 'schedule'
        : 'event',
  );
  const [cron, setCron] = useState(
    automation?.schedule?.cron ??
      (start?.trigger.kind === 'schedule' ? start.trigger.cron : '0 6 * * *'),
  );
  const [timeZone, setTimeZone] = useState(
    automation?.schedule?.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
  );
  const [events, setEvents] = useState<AutomationEventKind[]>(
    automation?.event?.events ?? startEvent?.events ?? [],
  );
  const [branchPattern, setBranchPattern] = useState(
    automation?.event?.branchPattern ?? startEvent?.branchPattern ?? '',
  );
  const [providers, setProviders] = useState<SourceControlProviderKind[]>(
    automation?.event?.providers ?? startEvent?.providers ?? [],
  );
  const [maxRunsPerHour, setMaxRunsPerHour] = useState(
    String(
      automation?.event?.maxRunsPerHour ??
        startEvent?.maxRunsPerHour ??
        DEFAULT_AUTOMATION_EVENT_RUNS_PER_HOUR,
    ),
  );
  // A blank automation runs as soon as it is saved, as before; a starter is read first.
  const [enabled, setEnabled] = useState(start === undefined);
  const [agent, setAgent] = useState<SessionAgentChoice>(automation?.agent ?? {});
  const nameInput = useRef<HTMLInputElement>(null);

  // The protocol schema calls parseCronExpression and cronMinIntervalMinutes.
  const schedule = AutomationScheduleSchema.safeParse({ cron, timeZone: timeZone.trim() });
  const issues = schedule.error?.issues ?? [];
  const stableCron = schedule.data?.cron;
  const stableZone = schedule.data?.timeZone;
  const eventTrigger = AutomationEventTriggerSchema.safeParse({
    events,
    branchPattern: branchPattern.trim() === '' ? null : branchPattern,
    providers,
    maxRunsPerHour: maxRunsPerHour.trim() === '' ? Number.NaN : Number(maxRunsPerHour),
  });
  const eventIssue = (field: string) =>
    eventTrigger.error?.issues.find((issue) => issue.path[0] === field);
  const save = useMutation({
    mutationFn: async () => {
      const request = CreateAutomationRequestSchema.parse({
        name,
        prompt,
        ...(trigger === 'schedule' ? { schedule: schedule.data } : { event: eventTrigger.data }),
        agent,
        ...(automation === undefined ? { enabled } : {}),
      });
      if (automation === undefined) return createAutomation(project.id, request);
      // The list switch owns enabled state. An edit does not write a stale copy back.
      return updateAutomation(automation.id, {
        name: request.name,
        prompt: request.prompt,
        ...(trigger === 'schedule' ? { schedule: request.schedule } : { event: request.event }),
        agent: request.agent,
      });
    },
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: ['automations', project.id] });
      onSaved?.();
      onClose();
    },
  });
  const triggerValid = trigger === 'schedule' ? schedule.success : eventTrigger.success;
  const canSave = triggerValid && name.trim() !== '' && prompt.trim() !== '';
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
        {start !== undefined && (
          <p className="text-secondary text-ink-3">
            Started from the “{start.title}” template. Read the prompt and the trigger, change what
            you need, then save.
          </p>
        )}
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
          // A starter's prompt is meant to be read before it is saved.
          rows={start === undefined ? undefined : 9}
          required
        />
        <div className="grid gap-1.5">
          <span className="text-secondary font-medium text-ink-2">Runs</span>
          <SegmentedControl<TriggerKind>
            label="Runs"
            className="w-fit"
            options={[
              { value: 'schedule', label: 'On a schedule' },
              { value: 'event', label: 'On events' },
            ]}
            value={trigger}
            onChange={setTrigger}
          />
        </div>
        {trigger === 'schedule' ? (
          <>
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
          </>
        ) : (
          <>
            {eventGroups.map((group, index) => (
              <ToggleChoices<AutomationEventKind>
                key={group.title}
                label={group.title}
                items={group.kinds.map((kind) => ({ value: kind, label: eventLabels[kind] }))}
                selected={events}
                onChange={setEvents}
                hint={
                  index === eventGroups.length - 1 && events.length === 0
                    ? 'Choose at least one event.'
                    : undefined
                }
              />
            ))}
            <TextField
              label="Branch pattern"
              value={branchPattern}
              onChange={(event) => {
                setBranchPattern(event.target.value);
              }}
              maxLength={MAX_BRANCH_PATTERN_LENGTH}
              error={eventIssue('branchPattern')?.message}
              placeholder="Any branch"
              hint="* matches within a path segment, ** across segments, for example orch/**."
              spellCheck={false}
              className="[&_input]:font-mono mobile:[&_input]:h-10"
            />
            <ToggleChoices<SourceControlProviderKind>
              label="Providers"
              items={SOURCE_CONTROL_PROVIDERS.map((provider) => ({
                value: provider,
                label: SOURCE_CONTROL_PROVIDER_PROFILES[provider].label,
              }))}
              selected={providers}
              onChange={setProviders}
              hint="None selected: every provider. Session and automation events without a pull request have none."
            />
            <TextField
              label="Runs per hour, at most"
              type="number"
              inputMode="numeric"
              min={1}
              max={MAX_AUTOMATION_EVENT_RUNS_PER_HOUR}
              step={1}
              value={maxRunsPerHour}
              onChange={(event) => {
                setMaxRunsPerHour(event.target.value);
              }}
              error={
                eventIssue('maxRunsPerHour') === undefined
                  ? undefined
                  : `A whole number from 1 to ${String(MAX_AUTOMATION_EVENT_RUNS_PER_HOUR)}`
              }
              hint="An event over the limit is recorded as skipped. An automation never runs on events its own runs caused."
              className="max-w-[240px] mobile:max-w-none mobile:[&_input]:h-10"
            />
            <PromptVariables />
          </>
        )}
        <AgentChoice project={project} agent={agent} onChange={setAgent} />
        {automation === undefined && (
          <SettingsRow
            label="Enabled"
            description={
              enabled
                ? 'Runs from the moment you save it.'
                : 'Saved paused. Turn it on here or from the list when you are ready.'
            }
            control={({ labelId, descriptionId }) => (
              <Toggle
                aria-labelledby={labelId}
                aria-describedby={descriptionId}
                checked={enabled}
                onCheckedChange={setEnabled}
                disabled={save.isPending}
              />
            )}
          />
        )}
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
