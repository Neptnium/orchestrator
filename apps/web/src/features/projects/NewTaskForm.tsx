import { AccountPicker } from '../agent-accounts/AccountPicker';
import {
  APPROVAL_MODE_INFO,
  modelProvider,
  CreateSessionRequestSchema,
  MAX_PROMPT_LENGTH,
  MAX_SESSION_TITLE_LENGTH,
  PromptRequestSchema,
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
import { Textarea } from '../../ui/Textarea';
import { IssuePicker } from '../issue-trackers/IssuePicker';
import { createProjectSession } from './api';
import { upsertActiveSession } from './project-stream';
import { ProjectAvatar } from './ProjectAvatar';
import { projectKeys, scopeSessionsQuery } from './queries';
import { sendPrompt } from '../session/api';
import { driversQuery } from '../session/queries';
import { agentChoices, connectedAgentChoices } from '../session/composer/catalog';
import { useDraftAgentOptions } from '../session/composer/use-draft-agent-options';
import { ModelPicker, type ModelSelection } from '../session/composer/ModelPicker';
import { agentOptionsField } from '../session/composer/settings';
import { useProjectStreamHub } from './use-project-stream';

/** A task to create: the session, and the first prompt to send to it (none for an issue). */
export interface NewProjectTask {
  /** The session to create. */
  request: CreateSessionRequest;
  /** What the agent should do, sent as the first prompt; null when the server sends one. */
  prompt: string | null;
}

/** The creation of a worker in a project, see {@link useCreateProjectTask}. */
export type CreateProjectTaskMutation = UseMutationResult<CreatedTask, Error, NewProjectTask>;

/**
 * The task was created but its first prompt was not: the form keeps the text
 * and offers to open the task instead of creating it again.
 */
export class TaskPromptNotSent extends Error {
  /**
   * Records the created task and why its prompt was refused.
   * @param session - The created task.
   * @param cause - Why the prompt was refused.
   */
  constructor(
    readonly session: SessionDetail,
    cause: unknown,
  ) {
    super(`The task was created, but its instructions were not sent: ${errorMessage(cause)}`);
  }
}

/**
 * Names a task after what it should do: the first non-empty line, on one
 * line, cut to the title's maximum length.
 * @param text - What the agent should do.
 * @returns The title; empty for blank text.
 */
export function taskTitle(text: string): string {
  const line = (text.split('\n').find((part) => part.trim() !== '') ?? '').replace(/\s+/g, ' ');
  const title = line.trim();
  return title.length > MAX_SESSION_TITLE_LENGTH
    ? `${title.slice(0, MAX_SESSION_TITLE_LENGTH - 1)}…`
    : title;
}

/** What a task creation resolves to: the new session, and the stream mark when it started. */
export interface CreatedTask {
  /** The new session. */
  detail: SessionDetail;
  /** `ProjectStreamHub.mark()` when the request started. */
  since: number;
}

/**
 * Creates a worker in a project (`POST /api/sessions`), then sends what it
 * should do as its first prompt (`POST /api/sessions/:id/prompts`, as the
 * project-less chat does): on success the new session shows in the project's
 * list at once, `onCreated` runs and its page opens. Held by the dialog, so
 * it can refuse to close while the request runs. A refused prompt fails with
 * {@link TaskPromptNotSent}, after the session is listed.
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
  const remember = (detail: SessionDetail, since: number) => {
    const { sandbox: _sandbox, sandboxSharing: _sandboxSharing, ...summary } = detail;
    // A snapshot newer than the request that lacks it: the stream sends it.
    hub.applySession(summary, since);
    // The sidebar polls this list on the session page it opens next.
    queryClient.setQueryData<readonly SessionSummary[]>(projectKeys.sessions(projectId), (list) =>
      list === undefined ? list : upsertActiveSession(list, summary),
    );
    void queryClient.invalidateQueries({ queryKey: projectKeys.sessions(projectId) });
  };
  return useMutation({
    mutationFn: async ({ request, prompt }: NewProjectTask): Promise<CreatedTask> => {
      const since = hub.mark();
      const detail = await createProjectSession(request);
      if (prompt !== null) {
        try {
          await sendPrompt(detail.id, prompt);
        } catch (error) {
          remember(detail, since);
          throw new TaskPromptNotSent(detail, error);
        }
      }
      return { detail, since };
    },
    onSuccess: async ({ detail, since }) => {
      remember(detail, since);
      onCreated();
      await navigate({ to: '/sessions/$sessionId', params: { sessionId: detail.id } });
    },
  });
}

/** Props of {@link NewTaskForm}. */
export interface NewTaskFormProps {
  /** Project the worker belongs to. */
  project: Project;
  /** Receives the task field, the dialog's first focus. */
  titleRef: RefObject<HTMLTextAreaElement | null>;
  /** The creation, held by the dialog ({@link useCreateProjectTask}). */
  mutation: CreateProjectTaskMutation;
  /** Called by the Cancel button. */
  onCancel: () => void;
}

/**
 * The form of the "+ Task" dialog: what the worker should do (sent as its
 * first prompt; its title, name and branch come from the first line; from an
 * issue, the text is only the title and the server sends the issue) and the
 * agent, among the connected ones. Validated with `CreateSessionRequestSchema`
 * and `PromptRequestSchema`; the new session shows in the project's list at
 * once and its page opens.
 *
 * @param props - Project, title ref, the creation and the cancel handler.
 * @returns The form.
 */
export function NewTaskForm({ project, titleRef, mutation, onCancel }: NewTaskFormProps) {
  const [text, setText] = useState('');
  const navigate = useNavigate();
  const fieldId = useId();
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
  const draft: ModelSelection = chosen ?? {
    driver: worker.driver,
    model: worker.model,
    effort: worker.effort,
  };
  const [accountId, setAccountId] = useState<string>();
  const [titleError, setTitleError] = useState<string | null>(null);
  const drivers = useQuery(driversQuery(project.id, accountId));
  const agentLabelId = useId();
  const choices = agentChoices({
    catalog: { drivers: drivers.data, failed: drivers.isError },
    include: draft.driver,
  });
  // With its agent options (`{}`: none on), so the picker offers them here as
  // in a running session; a choice is sent at creation with the rest. Only
  // what the catalog offers now for the model: a refresh, another account or
  // another model can take an option away, and the form then says so.
  const drafted = useDraftAgentOptions(choices, draft);
  const selection: ModelSelection = { ...draft, agentOptions: drafted.agentOptions };
  // The picker hides unconnected providers; never submit one it does not show.
  const noConnectedAgent =
    drivers.data !== undefined &&
    !connectedAgentChoices(choices).some(
      (choice) => choice.id === selection.driver && choice.available === true,
    );
  // From an issue the text names the task and the server sends the issue.
  const title = issue === null ? taskTitle(text) : text.trim();
  const slug = sessionSlug(title);
  const unsent = mutation.error instanceof TaskPromptNotSent ? mutation.error : null;
  const [copied, setCopied] = useState<'copied' | 'failed' | null>(null);

  const onSubmit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (noConnectedAgent) return;
    const { agentOptions: _draft, ...agent } = chosen ?? { driver: worker.driver };
    const choice = {
      ...agent,
      // Chosen here, stored with the session, applied before its first turn.
      ...agentOptionsField(selection.agentOptions),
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
    const prompt = PromptRequestSchema.safeParse({ text });
    if (!parsed.success || title === '' || (issue === null && !prompt.success)) {
      setTitleError(
        issue === null
          ? `Describe the task (up to ${String(MAX_PROMPT_LENGTH)} characters).`
          : `Name the task (up to ${String(MAX_SESSION_TITLE_LENGTH)} characters).`,
      );
      return;
    }
    setTitleError(null);
    const { name, title: validTitle, projectId, role } = parsed.data;
    mutation.mutate({
      request: {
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
      },
      prompt: issue === null && prompt.success ? prompt.data.text : null,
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
          setText(summary.title.slice(0, MAX_SESSION_TITLE_LENGTH));
          setTitleError(null);
          titleRef.current?.focus();
        }}
        onClear={() => {
          setIssue(null);
          titleRef.current?.focus();
        }}
      />
      <div className="flex flex-col gap-1.5">
        <Textarea
          ref={titleRef}
          id={fieldId}
          label="Task"
          required
          rows={3}
          maxLength={issue === null ? MAX_PROMPT_LENGTH : MAX_SESSION_TITLE_LENGTH}
          autoComplete="off"
          placeholder="What should the agent do?"
          value={text}
          aria-invalid={titleError === null ? undefined : true}
          aria-describedby={`${fieldId}-hint${titleError === null ? '' : ` ${fieldId}-error`}`}
          onChange={(event) => {
            setText(event.target.value);
          }}
        />
        <p id={`${fieldId}-hint`} className="m-0 text-meta text-ink-3">
          {title === ''
            ? issue === null
              ? 'Sent to the agent as its first message. The first line names the task and its branch.'
              : 'The issue is sent to the agent. This names the task and its branch.'
            : `${issue === null ? 'Sent to the agent. ' : ''}Branch ${workerBranchName(project.branchPrefix, slug)}, from ${project.defaultBranch}.`}
        </p>
        {titleError !== null && (
          <p id={`${fieldId}-error`} className="m-0 text-meta text-red">
            {titleError}
          </p>
        )}
      </div>
      <div className="flex flex-col gap-1.5">
        <span id={agentLabelId} className="text-secondary font-medium text-ink-2">
          Agent
        </span>
        <ModelPicker
          labelId={agentLabelId}
          agents={choices}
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
          connectedOnly
          onConnect={onCancel}
          disabled={mutation.isPending}
        />
        {drafted.removedNote !== null && (
          <span role="status" className="text-secondary text-ink-3">
            {drafted.removedNote}
          </span>
        )}
        {selection.driver === 'aider' && (
          <span className="text-secondary text-ink-3">
            Aider runs headless: {APPROVAL_MODE_INFO.auto_approve.label}.
          </span>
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
          {unsent === null
            ? errorMessage(mutation.error)
            : `${unsent.message} Copy them, then open the task and send them from its composer.`}
        </p>
      )}
      {copied !== null && (
        <p role="status" className="m-0 text-secondary text-ink-2">
          {copied === 'copied'
            ? 'Instructions copied.'
            : 'Could not copy. Select the text above and copy it.'}
        </p>
      )}
      <div className="flex flex-wrap justify-end gap-2 pt-1">
        <Button touchTarget onClick={onCancel} disabled={mutation.isPending} className="px-3.5">
          Cancel
        </Button>
        {unsent === null ? (
          <Button
            touchTarget
            type="submit"
            variant="primary"
            disabled={mutation.isPending || noConnectedAgent}
            title={noConnectedAgent ? 'Connect an agent in Settings, Agent accounts.' : undefined}
          >
            {mutation.isPending ? 'Starting…' : 'Start task'}
          </Button>
        ) : (
          <>
            <Button
              touchTarget
              onClick={() => {
                // The session composer keeps no draft: the text leaves with this dialog.
                // Outside a secure context `navigator.clipboard` is missing and throws.
                void (async () => {
                  try {
                    await navigator.clipboard.writeText(text);
                    setCopied('copied');
                  } catch {
                    setCopied('failed');
                  }
                })();
              }}
            >
              Copy instructions
            </Button>
            <Button
              touchTarget
              variant="primary"
              onClick={() => {
                onCancel();
                void navigate({
                  to: '/sessions/$sessionId',
                  params: { sessionId: unsent.session.id },
                });
              }}
            >
              Open the task
            </Button>
          </>
        )}
      </div>
    </form>
  );
}
