import {
  CreateSessionRequestSchema,
  DriverInfoSchema,
  MAX_SESSION_TITLE_LENGTH,
  sessionSlug,
  workerBranchName,
  type AgentDriverId,
  type CreateSessionRequest,
  type DriverInfo,
  type Project,
  type SessionDetail,
  type SessionIssueSelection,
  type TrackerIssueSummary,
  type SessionSummary,
} from '@app/protocol';
import {
  useMutation,
  useQuery,
  useQueryClient,
  type UseMutationResult,
} from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useId, useState, type RefObject, type SubmitEvent } from 'react';
import { errorMessage } from '../../lib/http';
import { AgentBadge } from '../../ui/AgentBadge';
import { AGENT_LABELS } from '../../ui/agents';
import { Button } from '../../ui/Button';
import { DropdownTrigger } from '../../ui/DropdownTrigger';
import { Menu, type MenuItem } from '../../ui/Menu';
import { TextField } from '../../ui/TextField';
import { IssuePicker } from '../issue-trackers/IssuePicker';
import { createProjectSession } from './api';
import { upsertActiveSession } from './project-stream';
import { ProjectAvatar } from './ProjectAvatar';
import { projectDriversQuery, projectKeys } from './queries';
import { useProjectStreamHub } from './use-project-stream';

/** Drivers shown before `GET /api/drivers` answers: the fake one, always available. */
const FALLBACK_DRIVERS: DriverInfo[] = DriverInfoSchema.array().parse([
  { id: 'fake', available: true, reason: null },
]);

/** Driver selected by default, as in the "New task" dialog of project-less sessions. */
const DEFAULT_DRIVER: AgentDriverId = 'fake';

/**
 * Menu entries of the agent picker (the same choices as the project-less
 * "New task" dialog): badge, name, and why a driver cannot be used here.
 *
 * @param drivers - Drivers from the server.
 * @returns The entries.
 */
function driverItems(drivers: readonly DriverInfo[]): MenuItem<AgentDriverId>[] {
  return drivers.map((driver) => ({
    value: driver.id,
    label: AGENT_LABELS[driver.id],
    leading: <AgentBadge agent={driver.id} decorative />,
    description: driver.available
      ? driver.id === 'fake'
        ? 'Scripted demo agent'
        : undefined
      : `Not configured${driver.reason === null ? '' : `: ${driver.reason}`}`,
    disabled: !driver.available,
  }));
}

/** The creation of a worker in a project, see {@link useCreateProjectTask}. */
export type CreateProjectTaskMutation = UseMutationResult<CreatedTask, Error, CreateSessionRequest>;

/** What a task creation resolves to: the new session, and the stream mark when it started. */
export interface CreatedTask {
  /** The new session. */
  detail: SessionDetail;
  /** `ProjectStreamHub.mark()` when the request started. */
  since: number;
}

/**
 * Creates a worker in a project (`POST /api/sessions`): on success the new
 * session shows in the project's list at once, `onCreated` runs and its page
 * opens. Held by the dialog, so it can refuse to close while the request runs.
 *
 * @param projectId - The project.
 * @param onCreated - Closes the dialog.
 * @returns The mutation.
 */
export function useCreateProjectTask(
  projectId: string,
  onCreated: () => void,
): CreateProjectTaskMutation {
  const queryClient = useQueryClient();
  const hub = useProjectStreamHub();
  const navigate = useNavigate();
  return useMutation({
    mutationFn: async (request: CreateSessionRequest): Promise<CreatedTask> => {
      const since = hub.mark();
      return { detail: await createProjectSession(request), since };
    },
    onSuccess: async ({ detail, since }) => {
      const { sandbox: _sandbox, ...summary } = detail;
      // A snapshot newer than the request that lacks it: the stream sends it.
      hub.applySession(summary, since);
      // The sidebar polls this list on the session page it opens next.
      queryClient.setQueryData<readonly SessionSummary[]>(
        projectKeys.sessions(projectId),
        (list) => (list === undefined ? list : upsertActiveSession(list, summary)),
      );
      void queryClient.invalidateQueries({ queryKey: projectKeys.sessions(projectId) });
      onCreated();
      await navigate({ to: '/sessions/$sessionId', params: { sessionId: detail.id } });
    },
  });
}

/** Props of {@link NewTaskForm}. */
export interface NewTaskFormProps {
  /** Project the worker belongs to. */
  project: Project;
  /** Receives the title input, the dialog's first focus. */
  titleRef: RefObject<HTMLInputElement | null>;
  /** The creation, held by the dialog ({@link useCreateProjectTask}). */
  mutation: CreateProjectTaskMutation;
  /** Called by the Cancel button. */
  onCancel: () => void;
}

/**
 * The form of the "+ Task" dialog: what the worker should do (its title; its
 * name and branch are derived from it) and the agent. Validated with
 * `CreateSessionRequestSchema`; the new session shows in the project's list
 * at once and its page opens.
 *
 * @param props - Project, title ref, the creation and the cancel handler.
 * @returns The form.
 */
export function NewTaskForm({ project, titleRef, mutation, onCancel }: NewTaskFormProps) {
  const [title, setTitle] = useState('');
  const [issue, setIssue] = useState<{
    selection: SessionIssueSelection;
    summary: TrackerIssueSummary;
  } | null>(null);
  const [driver, setDriver] = useState<AgentDriverId>(DEFAULT_DRIVER);
  const [titleError, setTitleError] = useState<string | null>(null);
  const drivers = useQuery(projectDriversQuery());
  const agentLabelId = useId();
  const slug = sessionSlug(title);

  const onSubmit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const parsed = CreateSessionRequestSchema.safeParse({
      name: slug,
      title,
      projectId: project.id,
      role: 'worker',
      driver,
      issue: issue?.selection,
    });
    if (!parsed.success || title.trim() === '') {
      setTitleError(`Describe the task (up to ${MAX_SESSION_TITLE_LENGTH} characters).`);
      return;
    }
    setTitleError(null);
    const { name, title: validTitle, projectId, role, driver: validDriver } = parsed.data;
    mutation.mutate({
      name,
      title: validTitle,
      projectId,
      role,
      driver: validDriver,
      ...(issue === null ? {} : { issue: issue.selection }),
    });
  };

  const items = driverItems(drivers.data ?? FALLBACK_DRIVERS);
  const selected = items.find((item) => item.value === driver);

  return (
    <form onSubmit={onSubmit} noValidate className="flex flex-col gap-4">
      <div className="flex min-w-0 items-center gap-2 text-secondary text-ink-2">
        <ProjectAvatar project={project} />
        <span className="clip font-medium">{project.name}</span>
      </div>
      <IssuePicker
        projectId={project.id}
        selected={issue?.summary ?? null}
        disabled={mutation.isPending}
        onSelect={(selection, summary) => {
          setIssue({ selection, summary });
          setTitle(summary.title.slice(0, MAX_SESSION_TITLE_LENGTH));
          setTitleError(null);
          titleRef.current?.focus();
        }}
        onClear={() => {
          setIssue(null);
          titleRef.current?.focus();
        }}
      />
      <TextField
        ref={titleRef}
        label="Task"
        required
        maxLength={MAX_SESSION_TITLE_LENGTH}
        autoComplete="off"
        placeholder="What should the agent do?"
        value={title}
        error={titleError}
        hint={
          title.trim() === ''
            ? 'Its branch is named after it.'
            : `Branch ${workerBranchName(project.branchPrefix, slug)}, from ${project.defaultBranch}.`
        }
        onChange={(event) => {
          setTitle(event.target.value);
        }}
        className="[&_input]:h-10"
      />
      <div className="flex flex-col gap-1.5">
        <span id={agentLabelId} className="text-secondary font-medium text-ink-2">
          Agent
        </span>
        <Menu
          label="Agent"
          items={items}
          value={driver}
          onSelect={setDriver}
          className="min-w-[280px]"
          renderTrigger={(props) => (
            <DropdownTrigger
              {...props}
              aria-labelledby={`${agentLabelId} ${props.id}`}
              leading={<AgentBadge agent={driver} decorative />}
              className="h-10 self-start"
            >
              {selected?.label ?? AGENT_LABELS[driver]}
            </DropdownTrigger>
          )}
        />
      </div>
      {mutation.isError && (
        <p role="alert" className="m-0 text-secondary text-red">
          {errorMessage(mutation.error)}
        </p>
      )}
      <div className="flex flex-wrap justify-end gap-2 pt-1">
        <Button touchTarget onClick={onCancel} disabled={mutation.isPending} className="px-3.5">
          Cancel
        </Button>
        <Button touchTarget type="submit" variant="primary" disabled={mutation.isPending}>
          {mutation.isPending ? 'Starting…' : 'Start task'}
        </Button>
      </div>
    </form>
  );
}
