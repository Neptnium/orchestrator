import {
  CreateSessionRequestSchema,
  DriverInfoSchema,
  MAX_SESSION_TITLE_LENGTH,
  sessionSlug,
  workerBranchName,
  type AgentDriverId,
  type DriverInfo,
  type Project,
} from '@app/protocol';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useId, useRef, useState, type RefObject, type SubmitEvent } from 'react';
import { errorMessage } from '../../lib/http';
import { AgentBadge } from '../../ui/AgentBadge';
import { AGENT_LABELS } from '../../ui/agents';
import { Button } from '../../ui/Button';
import { DropdownTrigger } from '../../ui/DropdownTrigger';
import { Menu, type MenuItem } from '../../ui/Menu';
import { Modal } from '../../ui/Modal';
import { TextField } from '../../ui/TextField';
import { createProjectSession } from './api';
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

/** Props of {@link NewTaskForm}. */
export interface NewTaskFormProps {
  /** Project the worker belongs to. */
  project: Project;
  /** Receives the title input, the dialog's first focus. */
  titleRef: RefObject<HTMLInputElement | null>;
  /** Called after the session is created (the page has moved to it). */
  onCreated: () => void;
  /** Called by the Cancel button. */
  onCancel: () => void;
}

/**
 * The form of the "+ Task" dialog: what the worker should do (its title; its
 * name and branch are derived from it) and the agent. Validated with
 * `CreateSessionRequestSchema`; the new session shows in the project's list
 * at once and its page opens.
 *
 * @param props - Project, title ref, success and cancel handlers.
 * @returns The form.
 */
export function NewTaskForm({ project, titleRef, onCreated, onCancel }: NewTaskFormProps) {
  const queryClient = useQueryClient();
  const hub = useProjectStreamHub();
  const navigate = useNavigate();
  const [title, setTitle] = useState('');
  const [driver, setDriver] = useState<AgentDriverId>(DEFAULT_DRIVER);
  const [titleError, setTitleError] = useState<string | null>(null);
  const drivers = useQuery(projectDriversQuery());
  const agentLabelId = useId();
  const mutation = useMutation({
    mutationFn: createProjectSession,
    onSuccess: async (detail) => {
      const { sandbox: _sandbox, ...summary } = detail;
      hub.applySession(summary);
      queryClient.setQueryData(projectKeys.sessionProject(detail.id), detail.projectId);
      void queryClient.invalidateQueries({ queryKey: projectKeys.sessions(project.id) });
      onCreated();
      await navigate({ to: '/sessions/$sessionId', params: { sessionId: detail.id } });
    },
  });
  const slug = sessionSlug(title);

  const onSubmit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const parsed = CreateSessionRequestSchema.safeParse({
      name: slug,
      title,
      projectId: project.id,
      role: 'worker',
      driver,
    });
    if (!parsed.success || title.trim() === '') {
      setTitleError(`Describe the task (up to ${MAX_SESSION_TITLE_LENGTH} characters).`);
      return;
    }
    setTitleError(null);
    const { name, title: validTitle, projectId, role, driver: validDriver } = parsed.data;
    mutation.mutate({ name, title: validTitle, projectId, role, driver: validDriver });
  };

  const items = driverItems(drivers.data ?? FALLBACK_DRIVERS);
  const selected = items.find((item) => item.value === driver);

  return (
    <form onSubmit={onSubmit} noValidate className="flex flex-col gap-4">
      <div className="flex min-w-0 items-center gap-2 text-secondary text-ink-2">
        <ProjectAvatar project={project} />
        <span className="clip font-medium">{project.name}</span>
      </div>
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
        <Button onClick={onCancel} className="h-10 px-3.5">
          Cancel
        </Button>
        <Button type="submit" variant="primary" disabled={mutation.isPending} className="h-10">
          {mutation.isPending ? 'Starting…' : 'Start task'}
        </Button>
      </div>
    </form>
  );
}

/** Props of {@link NewTaskModal}. */
export interface NewTaskModalProps {
  /** Whether the dialog is shown. */
  open: boolean;
  /** Project the task belongs to. */
  project: Project;
  /** Closes it; focus goes back to the control that opened it. */
  onClose: () => void;
}

/**
 * The "+ Task" dialog of a project (V2 modal): starts a worker session on
 * its own branch of the project's repository. The form is mounted only while
 * open, so it starts empty each time.
 *
 * @param props - Open state, project and close handler.
 * @returns The dialog.
 */
export function NewTaskModal({ open, project, onClose }: NewTaskModalProps) {
  const titleRef = useRef<HTMLInputElement>(null);
  return (
    <Modal
      open={open}
      onClose={onClose}
      title="New task"
      className="max-w-[520px]"
      initialFocusRef={titleRef}
      closeOnVeilClick={false}
    >
      {open && (
        <NewTaskForm project={project} titleRef={titleRef} onCreated={onClose} onCancel={onClose} />
      )}
    </Modal>
  );
}
