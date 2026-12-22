import {
  AGENT_DRIVER_LABELS,
  AGENT_EFFORT_LABELS,
  APPROVAL_MODE_INFO,
  catalogRoleAgent,
  offeredRoleAgent,
  checkAgentSettings,
  ROLE_AGENT_LABELS,
  NO_AVAILABLE_ROLE_AGENT,
  type AgentEffort,
  type AgentSettingProblem,
  type ApprovalMode,
  type DriverInfo,
  type Project,
  type RoleAgent,
  type SessionRole,
} from '@app/protocol';
import { useQuery } from '@tanstack/react-query';
import { useId, useState, type ReactNode } from 'react';
import { errorMessage } from '../../../lib/http';
import { AgentBadge } from '../../../ui/AgentBadge';
import { Button } from '../../../ui/Button';
import { DropdownTrigger } from '../../../ui/DropdownTrigger';
import { Menu } from '../../../ui/Menu';
import { Spinner } from '../../../ui/Spinner';
import { projectDriversQuery } from '../../projects/queries';
import {
  approvalChoices,
  chooseApproval,
  chooseDriver,
  chooseEffort,
  chooseModel,
  DEFAULT_CHOICE,
  driverChoices,
  effortChoices,
  listedModel,
  modelChoices,
  problemMessage,
  type Choice,
} from '../agent-choices';
import { SettingRow } from '../controls';
import { FieldMessage, SectionTitle, TabScroll } from '../layout';
import { useProjectAgentPatch } from '../project-patch';
import { agentProblems } from '../api';

/*
 * The Agents tab (docs/protocol.md "Project settings", Agents): the agent
 * of each role, chosen from the driver catalog. Each choice saves at once
 * (no footer in the mockup) and shows before the server answers; a refused
 * choice goes back, and the server's problems (422 `AgentSettingsApiError`)
 * show on the field they name.
 */

/** Roles, in the order of the tab. */
const ROLES: readonly SessionRole[] = ['worker', 'orchestrator', 'reviewer'];

/** Field of a role's agent a picker edits. */
type AgentField = 'driver' | 'model' | 'effort';

/** Props of {@link Picker}. */
interface PickerProps {
  /** Accessible name of the menu ("Worker model"). */
  name: string;
  /** Text of the trigger. */
  text: string;
  /** Badge before the text. */
  leading?: ReactNode;
  /** Entries. */
  choices: readonly Choice[];
  /** Selected value. */
  value: string;
  /** The role has a save waiting or in flight. */
  disabled: boolean;
  /** Called with the chosen value when it differs. */
  onChoose: (value: string) => void;
  /** Id of the message explaining a problem with this field, if any. */
  problemId?: string;
}

/**
 * A dropdown of the tab: SPEC's field trigger and a radio menu.
 *
 * @param props - Names, entries, value and handler.
 * @returns The trigger and its menu.
 */
function Picker({
  name,
  text,
  leading,
  choices,
  value,
  disabled,
  onChoose,
  problemId,
}: PickerProps) {
  return (
    <Menu
      label={name}
      items={choices}
      value={value}
      placement="bottom-end"
      className="min-w-[220px]"
      onSelect={(next) => {
        if (!disabled && next !== value) onChoose(next);
      }}
      renderTrigger={(props) => (
        <DropdownTrigger
          {...props}
          disabled={disabled}
          aria-label={`${name}: ${text}`}
          aria-invalid={problemId === undefined ? undefined : true}
          aria-describedby={problemId}
          leading={leading}
          className={`max-w-full mobile:h-10 ${problemId === undefined ? '' : 'border-red!'}`}
        >
          <span className="clip">{text}</span>
        </DropdownTrigger>
      )}
    />
  );
}

/** Props of {@link RoleSection}. */
interface RoleSectionProps {
  /** The project. */
  project: Project;
  /** The role. */
  role: SessionRole;
  /** The driver catalog, or undefined while it loads (or failed). */
  drivers: readonly DriverInfo[] | undefined;
  /** First section of the tab. */
  first: boolean;
}

/**
 * The settings of one role: its agent (driver, model, effort) and its
 * approval mode.
 *
 * @param props - Project, role, catalog and position.
 * @returns The section.
 */
function RoleSection({ project, role, drivers, first }: RoleSectionProps) {
  const { patch, pending } = useProjectAgentPatch(project.id, role);
  const [refused, setRefused] = useState<{
    agent: RoleAgent;
    problems: AgentSettingProblem[];
  } | null>(null);
  const [announcement, setAnnouncement] = useState('');
  const headingId = useId();
  const problemIds = { driver: useId(), model: useId(), effort: useId() };
  // A role the project never set offers Auto, as a new session gets it.
  const saved = offeredRoleAgent(project.settings, role);
  const selected =
    saved.driver === 'fake' && drivers === undefined
      ? undefined
      : catalogRoleAgent(saved, drivers ?? []);
  const agent = selected ?? saved;
  const roleLabel = ROLE_AGENT_LABELS[role];
  const short = role === 'orchestrator' ? 'Orchestrator' : roleLabel;
  const driver = drivers?.find((entry) => entry.id === agent.driver);
  // The server's refusal wins until the next choice; otherwise the catalog's own check.
  const problems =
    refused?.problems ??
    (drivers === undefined || selected === undefined
      ? []
      : checkAgentSettings(agent, drivers, role));
  const problemOn = (field: AgentField): AgentSettingProblem | undefined =>
    problems.find((problem) => problem.field === field);

  const save = (next: RoleAgent): void => {
    setRefused(null);
    setAnnouncement('');
    patch.mutate(
      { settings: { agents: { [role]: next } } },
      {
        onSuccess: () => {
          setAnnouncement(`${roleLabel} saved.`);
        },
        onError: (error) => {
          const problems = agentProblems(error);
          setRefused(problems === null ? null : { agent: next, problems });
        },
      },
    );
  };

  const modelText =
    agent.model === null
      ? 'Default model'
      : (listedModel(driver, agent.model)?.label ?? agent.model);
  const effortText =
    agent.effort === null ? 'Default effort' : `${AGENT_EFFORT_LABELS[agent.effort]} effort`;
  const otherError = patch.isError && refused === null ? errorMessage(patch.error) : null;
  const agentProblemsShown = (['driver', 'model', 'effort'] as const).flatMap((field) => {
    const problem = problemOn(field);
    return problem === undefined ? [] : [{ field, problem }];
  });

  return (
    <section aria-labelledby={headingId}>
      <SectionTitle
        id={headingId}
        first={first}
        end={pending ? <Spinner size={12} tone="idle" label="Saving" /> : undefined}
      >
        {roleLabel}
      </SectionTitle>
      <SettingRow
        label="Agent"
        message={
          selected === undefined && drivers !== undefined ? (
            <FieldMessage>{NO_AVAILABLE_ROLE_AGENT}</FieldMessage>
          ) : agentProblemsShown.length > 0 || otherError !== null ? (
            <div className="flex flex-col gap-1">
              {agentProblemsShown.map(({ field, problem }) => (
                <FieldMessage key={field} id={problemIds[field]}>
                  {problemMessage(problem, refused?.agent ?? agent, drivers)}
                </FieldMessage>
              ))}
              {otherError !== null && (
                <FieldMessage>
                  Could not save the {short.toLowerCase()} agent: {otherError}
                </FieldMessage>
              )}
            </div>
          ) : undefined
        }
      >
        <span className="flex max-w-full flex-wrap justify-end gap-2">
          <Picker
            name={`${short} agent`}
            text={selected === undefined ? 'Choose an agent' : AGENT_DRIVER_LABELS[selected.driver]}
            leading={
              selected === undefined ? undefined : <AgentBadge agent={selected.driver} decorative />
            }
            choices={driverChoices(drivers, selected?.driver)}
            value={selected?.driver ?? DEFAULT_CHOICE}
            disabled={pending || drivers === undefined}
            problemId={problemOn('driver') === undefined ? undefined : problemIds.driver}
            onChoose={(value) => {
              save(chooseDriver(agent, value as RoleAgent['driver']));
            }}
          />
          <Picker
            name={`${short} model`}
            text={modelText}
            choices={modelChoices(driver, agent.model)}
            value={agent.model ?? DEFAULT_CHOICE}
            disabled={pending || selected === undefined}
            problemId={problemOn('model') === undefined ? undefined : problemIds.model}
            onChoose={(value) => {
              save(chooseModel(agent, value === DEFAULT_CHOICE ? null : value));
            }}
          />
          <Picker
            name={`${short} effort`}
            text={effortText}
            choices={effortChoices(driver, agent.model, agent.effort)}
            value={agent.effort ?? DEFAULT_CHOICE}
            disabled={pending || selected === undefined}
            problemId={problemOn('effort') === undefined ? undefined : problemIds.effort}
            onChoose={(value) => {
              save(chooseEffort(agent, value === DEFAULT_CHOICE ? null : (value as AgentEffort)));
            }}
          />
        </span>
      </SettingRow>
      <SettingRow label="Approval">
        <Picker
          name={`${short} approval`}
          text={APPROVAL_MODE_INFO[agent.approvalMode].label}
          choices={
            agent.driver === 'aider'
              ? approvalChoices(agent.driver).filter(({ value }) => value === 'auto_approve')
              : approvalChoices(agent.driver)
          }
          value={agent.approvalMode}
          disabled={pending || selected === undefined}
          onChoose={(value) => {
            save(chooseApproval(agent, value as ApprovalMode));
          }}
        />
      </SettingRow>
      <p role="status" className="v2-sr-only">
        {announcement}
      </p>
    </section>
  );
}

/**
 * The Agents tab.
 *
 * @param props - The project.
 * @returns The tab's content.
 */
export function AgentsTab({ project }: { project: Project }) {
  const catalog = useQuery(projectDriversQuery());
  return (
    <TabScroll>
      {catalog.isError && (
        <div className="flex flex-wrap items-center gap-2 pt-2">
          <FieldMessage>
            Could not load the agent catalog: {errorMessage(catalog.error)}
          </FieldMessage>
          <Button
            icon="refresh"
            disabled={catalog.isFetching}
            onClick={() => {
              void catalog.refetch();
            }}
          >
            Retry
          </Button>
        </div>
      )}
      {ROLES.map((role, index) => (
        <RoleSection
          key={role}
          project={project}
          role={role}
          drivers={catalog.data}
          first={index === 0}
        />
      ))}
    </TabScroll>
  );
}
