import { AccountPicker } from '../agent-accounts/AccountPicker';
import {
  modelProvider,
  CreateSessionRequestSchema,
  MAX_SESSION_TITLE_LENGTH,
  sessionSlug,
  workerBranchName,
  type CreateSessionRequest,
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
import { meQuery } from '../auth/queries';
import { Button } from '../../ui/Button';
import { TextField } from '../../ui/TextField';
import { IssuePicker } from '../issue-trackers/IssuePicker';
import { createProjectSession } from './api';
import { upsertActiveSession } from './project-stream';
import { ProjectAvatar } from './ProjectAvatar';
import { projectKeys, scopeSessionsQuery } from './queries';
import { driversQuery } from '../session/queries';
import { agentChoices } from '../session/composer/catalog';
import { ModelPicker, type ModelSelection } from '../session/composer/ModelPicker';
import { useProjectStreamHub } from './use-project-stream';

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
      const { sandbox: _sandbox, sandboxSharing: _sandboxSharing, ...summary } = detail;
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
  const [shareWith, setShareWith] = useState('');
  const me = useQuery(meQuery()).data;
  const sessions = useQuery(scopeSessionsQuery(project.id)).data ?? [];
  const sources = sessions.filter(
    (session) =>
      session.ownerId === me?.id &&
      session.sandboxId !== null &&
      session.archivedAt === null &&
      ['ready', 'running', 'waiting_permission'].includes(session.status),
  );
  const [issue, setIssue] = useState<{
    selection: SessionIssueSelection;
    summary: TrackerIssueSummary;
  } | null>(null);
  const worker = project.settings.agents.worker;
  const [chosen, setChosen] = useState<ModelSelection | null>(null);
  const selection = chosen ?? { driver: worker.driver, model: worker.model, effort: worker.effort };
  const [accountId, setAccountId] = useState<string>();
  const [titleError, setTitleError] = useState<string | null>(null);
  const drivers = useQuery(driversQuery(project.id, accountId));
  const agentLabelId = useId();
  const slug = sessionSlug(title);

  const onSubmit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const choice = {
      ...(chosen ?? { driver: worker.driver }),
      ...(selection.driver === 'aider' ? { approvalMode: 'auto_approve' as const } : {}),
    };
    const parsed = CreateSessionRequestSchema.safeParse({
      name: slug,
      title,
      projectId: project.id,
      role: 'worker',
      ...choice,
      issue: issue?.selection,
      shareSandboxWithSessionId: shareWith === '' ? undefined : shareWith,
    });
    if (!parsed.success || title.trim() === '') {
      setTitleError(`Describe the task (up to ${MAX_SESSION_TITLE_LENGTH} characters).`);
      return;
    }
    setTitleError(null);
    const { name, title: validTitle, projectId, role } = parsed.data;
    mutation.mutate({
      name,
      title: validTitle,
      projectId,
      role,
      ...choice,
      ...(accountId === undefined ? {} : { accountId }),
      ...(issue === null ? {} : { issue: issue.selection }),
      ...(parsed.data.shareSandboxWithSessionId === undefined
        ? {}
        : { shareSandboxWithSessionId: parsed.data.shareSandboxWithSessionId }),
    });
  };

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
        <ModelPicker
          labelId={agentLabelId}
          agents={agentChoices({
            catalog: { drivers: drivers.data, failed: drivers.isError },
            include: selection.driver,
          })}
          value={selection}
          onChange={(next) => {
            if (
              next.driver !== selection.driver ||
              modelProvider(next.model) !== modelProvider(selection.model)
            )
              setAccountId(undefined);
            setChosen(next);
          }}
          placement="bottom-start"
          variant="field"
          disabled={mutation.isPending}
        />
        {selection.driver === 'aider' && (
          <span className="text-secondary text-ink-3">Aider runs headless with Auto-approve.</span>
        )}
      </div>
      <AccountPicker
        driver={selection.driver}
        model={selection.model}
        organizationId={project.organizationId}
        value={accountId}
        onChange={setAccountId}
      />
      {(sources.length > 0 || shareWith !== '') && (
        <label className="flex flex-col gap-1.5 text-secondary font-medium text-ink-2">
          Sandbox
          <select
            value={shareWith}
            onChange={(event) => {
              setShareWith(event.target.value);
            }}
            disabled={mutation.isPending}
            className="h-10 rounded-[9px] border border-line-raised bg-surface px-2.5 text-ui text-ink"
          >
            <option value="">New sandbox</option>
            {sources.map((session) => (
              <option key={session.id} value={session.id}>
                Run in the sandbox of {session.title ?? session.name}
              </option>
            ))}
            {shareWith !== '' && !sources.some(({ id }) => id === shareWith) && (
              <option value={shareWith}>Selected session is unavailable</option>
            )}
          </select>
        </label>
      )}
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
