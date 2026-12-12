import {
  CUE_KIND_LABELS,
  CUE_KINDS,
  MAX_CUE_BODY_LENGTH,
  MAX_CUES_PER_PROJECT,
  sessionDisplayTitle,
  type Cue,
  type Project,
  type SessionStatus,
  type SessionSummary,
} from '@app/protocol';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { errorMessage } from '../../../lib/http';
import { SESSION_STATUS_LABELS } from '../../../lib/status';
import { Button } from '../../../ui/Button';
import { cx } from '../../../ui/cx';
import { Icon } from '../../../ui/Icon';
import { IconButton } from '../../../ui/IconButton';
import { Menu, type MenuItem } from '../../../ui/Menu';
import { SegmentedControl } from '../../../ui/SegmentedControl';
import { Spinner } from '../../../ui/Spinner';
import { TextField } from '../../../ui/TextField';
import { useScopeSessions, useSidebarSelection } from '../../projects/use-sidebar';
import { createCue, cueErrorCode, deleteCue, isMissingRoute, runCue, updateCue } from '../api';
import { ConfirmDialog } from '../ConfirmDialog';
import { PencilButton } from '../controls';
import { FieldMessage, TabScroll } from '../layout';
import { checkCueDraft, cueChanges, type CueDraft, type CueErrors } from '../cue-draft';
import { cuesQuery, settingsKeys } from '../queries';
import { useUnsavedChanges } from '../unsaved-changes';
import { formatCount } from '../validation';

/*
 * The Cues tab (docs/protocol.md "Cues"): the project's prompt and command
 * shortcuts, listed oldest first, created, edited and deleted here, and run
 * in one of the project's sessions from the row's play button (as the
 * mockup draws it). The composer's "+" menu runs them too (session feature).
 */

/** Statuses of a session a cue can be sent to; the server refuses the others. */
const RUNNABLE: readonly SessionStatus[] = [
  'provisioning',
  'ready',
  'running',
  'waiting_permission',
];

/**
 * Message of a refused cue request.
 *
 * @param error - The error.
 * @returns What to show.
 */
function cueMessage(error: unknown): string {
  switch (cueErrorCode(error)) {
    case 'limit_reached':
      return `A project holds at most ${String(MAX_CUES_PER_PROJECT)} cues.`;
    case 'session_closed':
      return 'That session is stopping or has ended.';
    case 'session_not_ready':
      return 'That session is still starting: try again once its agent runs.';
    case 'script_running':
      return 'Another command cue is running in that session.';
    case 'unsupported':
      return "That session's sandbox cannot run commands.";
    case null:
      return isMissingRoute(error) ? 'This server does not support cues yet.' : errorMessage(error);
  }
}

/** Props of {@link CueForm}. */
interface CueFormProps {
  /** Project id. */
  projectId: string;
  /** The cue edited, or null for a new one. */
  cue: Cue | null;
  /** Called with the saved cue. */
  onSaved: (cue: Cue) => void;
  /** Closes the form. */
  onCancel: () => void;
}

/**
 * The form of a new or edited cue: name, kind, prompt or command, and an
 * optional description.
 *
 * @param props - Project, cue and handlers.
 * @returns The form.
 */
function CueForm({ projectId, cue, onSaved, onCancel }: CueFormProps) {
  const initial: CueDraft = {
    name: cue?.name ?? '',
    kind: cue?.kind ?? 'prompt',
    body: cue?.body ?? '',
    description: cue?.description ?? '',
  };
  const [draft, setDraft] = useState(initial);
  const [errors, setErrors] = useState<CueErrors>({});
  const bodyId = useId();
  const changed =
    cue === null
      ? draft.name !== '' || draft.body !== '' || draft.description !== ''
      : cueChanges(cue, draft) !== null;
  useUnsavedChanges('cues.form', cue === null ? 'the new cue' : `the ${cue.name} cue`, changed);
  const save = useMutation({
    mutationFn: (request: CueDraft) => {
      const description = request.description.trim() === '' ? null : request.description.trim();
      if (cue === null) {
        return createCue(projectId, {
          name: request.name.trim(),
          kind: request.kind,
          body: request.body,
          description,
        });
      }
      return updateCue(cue.id, cueChanges(cue, request) ?? { name: cue.name });
    },
    onSuccess: onSaved,
  });
  const max = MAX_CUE_BODY_LENGTH[draft.kind];
  const update = (changes: Partial<CueDraft>): void => {
    setDraft({ ...draft, ...changes });
    setErrors({});
  };
  const onKeyDown = (event: KeyboardEvent<HTMLFormElement>): void => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    if (!save.isPending) onCancel();
  };

  return (
    <form
      noValidate
      aria-label={cue === null ? 'New cue' : `Edit ${cue.name}`}
      onKeyDown={onKeyDown}
      onSubmit={(event) => {
        event.preventDefault();
        if (save.isPending) return;
        if (cue !== null && !changed) {
          onCancel();
          return;
        }
        const found = checkCueDraft(draft);
        setErrors(found);
        if (Object.keys(found).length === 0) save.mutate(draft);
      }}
      className="flex flex-col gap-3 p-4"
    >
      <div className="flex flex-wrap items-start gap-3">
        <TextField
          label="Name"
          disabled={save.isPending}
          value={draft.name}
          error={errors.name ?? null}
          autoFocus
          autoComplete="off"
          placeholder="Run checks"
          onChange={(event) => {
            update({ name: event.target.value });
          }}
          className="min-w-[200px] flex-1 mobile:[&_input]:h-10"
        />
        <fieldset
          disabled={save.isPending}
          className="m-0 flex min-w-0 flex-col gap-1.5 border-0 p-0"
        >
          <span className="text-secondary font-medium text-ink-2">Kind</span>
          <SegmentedControl
            label="Kind"
            options={CUE_KINDS.map((value) => ({ value, label: CUE_KIND_LABELS[value] }))}
            value={draft.kind}
            onChange={(kind) => {
              update({ kind });
            }}
            className="mobile:[&_button]:h-10"
          />
        </fieldset>
      </div>
      <div className="flex flex-col gap-1.5">
        <label htmlFor={bodyId} className="text-secondary font-medium text-ink-2">
          {draft.kind === 'command' ? 'Command' : 'Prompt'}
        </label>
        <textarea
          id={bodyId}
          rows={draft.kind === 'command' ? 2 : 4}
          disabled={save.isPending}
          value={draft.body}
          spellCheck={draft.kind === 'prompt'}
          aria-invalid={errors.body === undefined ? undefined : true}
          aria-describedby={`${bodyId}-help`}
          placeholder={
            draft.kind === 'command'
              ? 'python3 tools/gzctf.py check'
              : 'Review the diff of your branch before opening the PR.'
          }
          onChange={(event) => {
            update({ body: event.target.value });
          }}
          className={cx(
            'block w-full resize-y rounded-control border bg-surface px-3.5 py-3 text-ink outline-0 placeholder:text-ink-3',
            draft.kind === 'command' ? 'mono text-code' : 'text-ui',
            errors.body === undefined ? 'border-line-strong' : 'border-red',
          )}
        />
        <div id={`${bodyId}-help`} className="flex flex-wrap gap-x-3 gap-y-1">
          {errors.body !== undefined && <FieldMessage>{errors.body}</FieldMessage>}
          <FieldMessage tone="note">
            {draft.kind === 'command'
              ? "Runs in the session's sandbox, for up to 30 minutes. Its output is for you; the agent does not read it."
              : 'Sent to the agent as your message.'}
          </FieldMessage>
          {draft.body.length >= Math.floor(max * 0.9) && (
            <FieldMessage tone={draft.body.length > max ? 'error' : 'note'} className="num ml-auto">
              {formatCount(draft.body.length)} / {formatCount(max)} characters
            </FieldMessage>
          )}
        </div>
      </div>
      <TextField
        label="Description (optional)"
        disabled={save.isPending}
        value={draft.description}
        error={errors.description ?? null}
        autoComplete="off"
        onChange={(event) => {
          update({ description: event.target.value });
        }}
        className="mobile:[&_input]:h-10"
      />
      {save.isError && <FieldMessage>{cueMessage(save.error)}</FieldMessage>}
      <div className="flex justify-end gap-2">
        <Button onClick={onCancel} disabled={save.isPending} className="h-[34px] mobile:h-10">
          Cancel
        </Button>
        <Button
          variant="primary"
          type="submit"
          disabled={save.isPending}
          className="h-[34px] mobile:h-10"
        >
          {save.isPending ? 'Saving…' : cue === null ? 'Create cue' : 'Save cue'}
        </Button>
      </div>
    </form>
  );
}

/** Props of {@link CueRow}. */
interface CueRowProps {
  /** The cue. */
  cue: Cue;
  /** Sessions it can be sent to, or undefined while they load. */
  sessions: readonly SessionSummary[] | undefined;
  /** No other cue form is open. */
  canEdit: boolean;
  /** Opens the edit form. */
  onEdit: () => void;
  /** Asks to delete it. */
  onDelete: () => void;
  /** Registers the edit button, for focus. */
  editRef: (node: HTMLButtonElement | null) => void;
}

/**
 * A cue of the list: kind tile, name and badge, body, and its buttons
 * (run or send, edit, delete).
 *
 * @param props - Cue, sessions and handlers.
 * @returns The row.
 */
function CueRow({ cue, sessions, canEdit, onEdit, onDelete, editRef }: CueRowProps) {
  const run = useMutation({
    mutationFn: (session: SessionSummary) => runCue(session.id, cue.id),
  });
  const command = cue.kind === 'command';
  const items: MenuItem<string>[] =
    sessions === undefined
      ? [{ value: '', label: 'Loading sessions…', disabled: true }]
      : sessions.length === 0
        ? [{ value: '', label: 'No running session in this project', disabled: true }]
        : sessions.map((session) => ({
            value: session.id,
            label: sessionDisplayTitle(session),
            description: SESSION_STATUS_LABELS[session.status],
          }));
  const target = run.variables === undefined ? '' : sessionDisplayTitle(run.variables);
  let outcome: ReactNode = null;
  if (run.isPending) outcome = <FieldMessage tone="note">Sending to {target}…</FieldMessage>;
  else if (run.isError) outcome = <FieldMessage>{cueMessage(run.error)}</FieldMessage>;
  else if (run.isSuccess) {
    outcome = (
      <FieldMessage tone="note">
        {command ? `Running in ${target}.` : `Sent to ${target}.`}
      </FieldMessage>
    );
  }
  return (
    <div className="flex flex-col gap-1 py-3.5 pr-2 pl-4">
      <div className="flex items-center gap-3.5">
        <span
          aria-hidden="true"
          className={cx(
            'inline-flex size-8 flex-none items-center justify-center rounded-control',
            command ? 'bg-surface-2 text-ink-2' : 'bg-violet/14 text-violet',
          )}
        >
          <Icon name={command ? 'terminal' : 'message'} />
        </span>
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <div className="flex min-w-0 items-center gap-2">
            <span className="clip font-medium">{cue.name}</span>
            <span
              className={cx(
                'flex-none rounded-pill px-2 py-0.5 text-meta',
                command ? 'bg-blue/12 text-link' : 'bg-violet/14 text-violet',
              )}
            >
              {CUE_KIND_LABELS[cue.kind]}
            </span>
          </div>
          <span className={cx('clip text-ink-2', command ? 'mono text-code' : 'text-secondary')}>
            {cue.body}
          </span>
          {cue.description !== null && (
            <span className="clip text-meta text-ink-3">{cue.description}</span>
          )}
        </div>
        <Menu
          label={command ? `Run ${cue.name} in` : `Send ${cue.name} to`}
          items={items}
          placement="bottom-end"
          className="max-h-[min(360px,60vh)]! max-w-[360px]! min-w-[260px]"
          onSelect={(sessionId) => {
            const session = sessions?.find((entry) => entry.id === sessionId);
            if (session !== undefined) run.mutate(session);
          }}
          renderTrigger={(props) => (
            <IconButton
              {...props}
              icon="cue"
              label={command ? `Run the ${cue.name} cue` : `Send the ${cue.name} cue`}
              className="size-[30px]! mobile:size-10!"
            />
          )}
        />
        <PencilButton
          ref={editRef}
          variant="list"
          label={`Edit the ${cue.name} cue`}
          disabled={!canEdit}
          onClick={onEdit}
        />
        <IconButton
          icon="trash"
          label={`Delete the ${cue.name} cue`}
          onClick={onDelete}
          className="size-[30px]! mobile:size-10!"
        />
      </div>
      {outcome !== null && <div className="pl-[46px]">{outcome}</div>}
    </div>
  );
}

/**
 * The Cues tab.
 *
 * @param props - The project.
 * @returns The tab's content.
 */
export function CuesTab({ project }: { project: Project }) {
  const queryClient = useQueryClient();
  const list = useQuery(cuesQuery(project.id));
  const cues = list.data ?? [];
  const { liveProjectId } = useSidebarSelection();
  const { sessions: scopeSessions } = useScopeSessions(
    project.id,
    liveProjectId === project.id,
    cues.length > 0,
  );
  const [form, setForm] = useState<{ cue: Cue | null } | null>(null);
  const [deleting, setDeleting] = useState<Cue | null>(null);
  const [announcement, setAnnouncement] = useState('');
  const newRef = useRef<HTMLButtonElement>(null);
  const editButtons = useRef(new Map<string, HTMLButtonElement>());
  const focusAfter = useRef<string | null>(null);
  const full = cues.length >= MAX_CUES_PER_PROJECT;
  const missing = list.isLoadingError && isMissingRoute(list.error);
  const sessions = scopeSessions?.filter(
    (session) => session.archivedAt === null && RUNNABLE.includes(session.status),
  );

  useEffect(() => {
    const target = focusAfter.current;
    if (target === null) return;
    focusAfter.current = null;
    (editButtons.current.get(target) ?? newRef.current)?.focus();
  });

  const remove = useMutation({
    mutationFn: (cue: Cue) => deleteCue(cue.id),
    onSuccess: (_answer, cue) => {
      queryClient.setQueryData<Cue[]>(settingsKeys.cues(project.id), (current) =>
        current?.filter((entry) => entry.id !== cue.id),
      );
      setDeleting(null);
      setAnnouncement(`${cue.name} deleted.`);
      focusAfter.current = 'new';
    },
  });

  const closeForm = (focus: string): void => {
    focusAfter.current = focus;
    setForm(null);
  };
  const saved = (cue: Cue): void => {
    queryClient.setQueryData<Cue[]>(settingsKeys.cues(project.id), (current = []) =>
      current.some((entry) => entry.id === cue.id)
        ? current.map((entry) => (entry.id === cue.id ? cue : entry))
        : [...current, cue],
    );
    setAnnouncement(`${cue.name} saved.`);
    closeForm(cue.id);
  };

  let body: ReactNode = null;
  if (list.isPending) {
    body = (
      <div className="flex justify-center py-8">
        <Spinner size={18} tone="idle" label="Loading cues" />
      </div>
    );
  } else if (list.data !== undefined) {
    body = (
      <>
        {form !== null && form.cue === null && (
          <div className="rounded-card border border-line-strong bg-surface">
            <CueForm
              projectId={project.id}
              cue={null}
              onSaved={saved}
              onCancel={() => {
                closeForm('new');
              }}
            />
          </div>
        )}
        {cues.length === 0 ? (
          form === null && (
            <p className="m-0 rounded-card border border-dashed border-line-strong px-4 py-5 text-center text-secondary text-ink-3">
              No cues yet. A cue saves a prompt or a command you run often.
            </p>
          )
        ) : (
          <ul
            aria-label="Cues"
            className="m-0 list-none overflow-hidden rounded-card border border-line bg-surface p-0"
          >
            {cues.map((cue) => (
              <li key={cue.id} className="border-b border-line last:border-b-0">
                {form?.cue?.id === cue.id ? (
                  <CueForm
                    projectId={project.id}
                    cue={cue}
                    onSaved={saved}
                    onCancel={() => {
                      closeForm(cue.id);
                    }}
                  />
                ) : (
                  <CueRow
                    cue={cue}
                    sessions={sessions}
                    canEdit={form === null}
                    onEdit={() => {
                      setForm({ cue });
                    }}
                    onDelete={() => {
                      remove.reset();
                      setDeleting(cue);
                    }}
                    editRef={(node) => {
                      if (node === null) editButtons.current.delete(cue.id);
                      else editButtons.current.set(cue.id, node);
                    }}
                  />
                )}
              </li>
            ))}
          </ul>
        )}
      </>
    );
  }

  return (
    <TabScroll className="flex flex-col gap-[18px] pt-2 *:flex-none">
      <p className="m-0 text-ink-2">
        Save commands and agent prompts as reusable shortcuts for this project.
      </p>
      <div className="flex flex-wrap items-center gap-1">
        <span className="text-secondary text-ink-3">
          {list.data !== undefined
            ? cues.length === 1
              ? '1 cue'
              : `${String(cues.length)} cues`
            : ''}
        </span>
        <Button
          ref={newRef}
          icon="plus"
          disabled={list.data === undefined || form !== null || full}
          onClick={() => {
            setForm({ cue: null });
          }}
          className="ml-auto h-[34px] mobile:h-10"
        >
          New cue
        </Button>
      </div>
      {full && (
        <FieldMessage tone="note">
          {MAX_CUES_PER_PROJECT} of {MAX_CUES_PER_PROJECT} cues: delete one to add another.
        </FieldMessage>
      )}
      {list.isError && (
        <div className="flex flex-col items-start gap-2 rounded-card border border-line px-4 py-4">
          <p role="alert" className="m-0 text-ink-2">
            {missing
              ? 'This server does not support cues yet.'
              : `Could not ${list.isRefetchError ? 'refresh' : 'load'} the cues: ${errorMessage(list.error)}`}
          </p>
          {!missing && (
            <Button
              icon="refresh"
              disabled={list.isFetching}
              onClick={() => {
                void list.refetch();
              }}
            >
              Retry
            </Button>
          )}
        </div>
      )}
      {body}
      <p className="m-0 text-secondary text-ink-3">
        Cues show up in the composer&apos;s + menu. A command cue runs in the session&apos;s
        sandbox; a prompt cue is sent to the agent as your message.
      </p>
      <p role="status" className="v2-sr-only">
        {announcement}
      </p>
      <ConfirmDialog
        open={deleting !== null}
        title={`Delete ${deleting?.name ?? 'cue'}?`}
        description="It leaves the composer's + menu of every session of this project."
        confirmLabel="Delete"
        pendingLabel="Deleting…"
        destructive
        pending={remove.isPending}
        error={remove.error}
        onConfirm={() => {
          if (deleting !== null) remove.mutate(deleting);
        }}
        onClose={() => {
          if (deleting !== null) focusAfter.current = deleting.id;
          setDeleting(null);
        }}
      />
    </TabScroll>
  );
}
