import { MAX_ENV_VARIABLES, type EnvironmentVariable, type Project } from '@app/protocol';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { formatRelativeTime } from '../../../lib/format';
import { errorMessage } from '../../../lib/http';
import { useNow } from '../../../lib/use-now';
import { Button } from '../../../ui/Button';
import { cx } from '../../../ui/cx';
import { IconButton } from '../../../ui/IconButton';
import { Spinner } from '../../../ui/Spinner';
import { TextField } from '../../../ui/TextField';
import {
  deleteEnvironmentVariable,
  environmentErrorCode,
  importEnvironment,
  isMissingRoute,
  putEnvironmentVariable,
} from '../api';
import { ConfirmDialog } from '../ConfirmDialog';
import { PencilButton } from '../controls';
import { EncryptionKeyHelp } from '../EncryptionKeyHelp';
import { newNameProblem, readPaste, valueNote, valueProblem } from '../environment-form';
import { FieldMessage, TabScroll } from '../layout';
import { environmentQuery, settingsKeys } from '../queries';
import { useUnsavedChanges } from '../unsaved-changes';

/*
 * The Environment tab (docs/protocol.md "Environment"): the project's
 * variables by name, with whether a value is set and when it changed. A
 * value is write-only: typed into a field that is never prefilled, sent
 * once and cleared at once, never shown again (no reveal control). It is
 * sent with a plain request, not as a mutation's variables (which the
 * query client keeps), and never put in the URL, storage or a log.
 */

/** Look of the value fields: the code font, the mockup's textarea. */
const VALUE_FIELD =
  'mono block w-full resize-y rounded-control border bg-surface px-3.5 py-3 text-code text-ink outline-0 placeholder:font-ui placeholder:text-ink-3';

/**
 * Message of a refused environment change.
 *
 * @param error - The error.
 * @returns What to show (the server's messages never quote a value).
 */
function environmentMessage(error: unknown): string {
  const code = environmentErrorCode(error);
  if (code === 'limit_reached') return `Limit reached: ${errorMessage(error)}`;
  if (code === 'encryption_key_missing') {
    return 'This server has no encryption key (ORCH_ENVIRONMENT_KEY), so it cannot store values.';
  }
  if (isMissingRoute(error)) return 'This server does not store environment variables yet.';
  return errorMessage(error);
}

/**
 * Tells whether a refused change means the server has no encryption key.
 *
 * @param error - The error.
 * @returns True for `encryption_key_missing`: the form then shows how to set the key.
 */
function isKeyMissing(error: unknown): boolean {
  return environmentErrorCode(error) === 'encryption_key_missing';
}

/**
 * Puts a variable into a list, by name.
 *
 * @param list - The list.
 * @param variable - The variable created or replaced.
 * @returns The new list, sorted by name.
 */
function upsert(list: readonly EnvironmentVariable[], variable: EnvironmentVariable) {
  return [...list.filter((entry) => entry.name !== variable.name), variable].sort((a, b) =>
    a.name.localeCompare(b.name),
  );
}

/**
 * Handles Escape inside a form, cancelling it when a save is idle.
 *
 * @param onCancel - Closes the form.
 * @param pending - Whether a request is being submitted.
 * @returns The keydown handler.
 */
function escapeCancels(onCancel: () => void, pending: boolean) {
  return (event: KeyboardEvent<HTMLElement>): void => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    if (!pending) onCancel();
  };
}

/** Props of {@link ValueForm}. */
interface ValueFormProps {
  /** Project id. */
  projectId: string;
  /** The variable whose value is replaced, or null to add one. */
  replacing: string | null;
  /** Names the project already has. */
  existing: ReadonlySet<string>;
  /** Called with the saved variable (no value). */
  onSaved: (variable: EnvironmentVariable) => void;
  /** Closes the form. */
  onCancel: () => void;
}

/**
 * The form that adds a variable or replaces a value: a name (when adding),
 * a value field that starts empty, Save and Cancel. The value is cleared as
 * soon as it is sent.
 *
 * @param props - Project, mode, names and handlers.
 * @returns The form.
 */
function ValueForm({ projectId, replacing, existing, onSaved, onCancel }: ValueFormProps) {
  const [name, setName] = useState(replacing ?? '');
  const [value, setValue] = useState('');
  const [nameError, setNameError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [keyMissing, setKeyMissing] = useState(false);
  const [pending, setPending] = useState(false);
  const valueId = useId();
  const noteId = useId();
  const note = valueNote(value);
  useUnsavedChanges(
    'environment.form',
    replacing === null ? 'the new variable' : replacing,
    value !== '' || (replacing === null && name !== ''),
  );

  const submit = async (): Promise<void> => {
    if (pending) return;
    const problem = replacing === null ? newNameProblem(name, existing) : null;
    setNameError(problem);
    const invalid = valueProblem(value);
    setError(invalid);
    setKeyMissing(false);
    if (problem !== null || invalid !== null) return;
    const sent = value;
    // The value leaves the form's state now: whatever the answer, it is not kept.
    setValue('');
    setPending(true);
    try {
      onSaved(await putEnvironmentVariable(projectId, name, sent));
    } catch (caught) {
      const noKey = isKeyMissing(caught);
      setKeyMissing(noKey);
      setError(
        `${environmentMessage(caught)} ${noKey ? 'Type the value again once the key is set.' : 'Type the value again to retry.'}`,
      );
    } finally {
      setPending(false);
    }
  };

  return (
    <form
      noValidate
      aria-label={replacing === null ? 'Add variable' : `Replace ${replacing}`}
      onKeyDown={escapeCancels(onCancel, pending)}
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
      className="flex flex-col gap-3 p-4"
    >
      {replacing === null ? (
        <TextField
          label="Name"
          disabled={pending}
          value={name}
          error={nameError}
          autoFocus
          autoComplete="off"
          spellCheck={false}
          placeholder="GZCTF_TOKEN"
          onChange={(event) => {
            setName(event.target.value);
            setNameError(null);
          }}
          className="[&_input]:font-code [&_input]:text-mono mobile:[&_input]:h-10"
        />
      ) : (
        <p className="m-0 text-secondary text-ink-2">
          New value for <span className="mono text-ink">{replacing}</span>. The current value is
          never shown; saving replaces it.
        </p>
      )}
      <div className="flex flex-col gap-1.5">
        <label htmlFor={valueId} className="text-secondary font-medium text-ink-2">
          Value
        </label>
        <textarea
          id={valueId}
          rows={2}
          disabled={pending}
          value={value}
          autoFocus={replacing !== null}
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="off"
          spellCheck={false}
          placeholder="Written once, never shown again"
          aria-invalid={error === null ? undefined : true}
          aria-describedby={note === null && error === null ? undefined : noteId}
          onChange={(event) => {
            setValue(event.target.value);
            setError(null);
            setKeyMissing(false);
          }}
          className={cx(VALUE_FIELD, error === null ? 'border-line-strong' : 'border-red')}
        />
        <div id={noteId} className="flex flex-col gap-1">
          {error !== null && <FieldMessage>{error}</FieldMessage>}
          {note !== null && <FieldMessage tone={note.tone}>{note.text}</FieldMessage>}
        </div>
        {keyMissing && <EncryptionKeyHelp className="text-meta text-ink-2" />}
      </div>
      <div className="flex justify-end gap-2">
        <Button onClick={onCancel} disabled={pending} className="h-[34px] mobile:h-10">
          Cancel
        </Button>
        <Button variant="primary" type="submit" disabled={pending} className="h-[34px] mobile:h-10">
          {pending ? 'Saving…' : replacing === null ? 'Save variable' : 'Save value'}
        </Button>
      </div>
    </form>
  );
}

/** Props of {@link PastePanel}. */
interface PastePanelProps {
  /** Project id. */
  projectId: string;
  /** Names the project already has. */
  existing: ReadonlySet<string>;
  /** Called with the whole list after the import. */
  onImported: (list: EnvironmentVariable[], count: number) => void;
  /** Closes the panel. */
  onCancel: () => void;
}

/**
 * "Paste .env": a field for the text of a `.env` file, read with the
 * protocol's `parseDotEnv` as it is typed. It lists the names it found,
 * which ones replace a value, the lines it skipped (by number, never with
 * their value) and the short values, then imports them in one request.
 *
 * @param props - Project, names and handlers.
 * @returns The panel.
 */
function PastePanel({ projectId, existing, onImported, onCancel }: PastePanelProps) {
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [keyMissing, setKeyMissing] = useState(false);
  const [pending, setPending] = useState(false);
  const fieldId = useId();
  const summaryId = useId();
  const { variables, summary } = readPaste(text, existing);
  useUnsavedChanges('environment.paste', 'the pasted variables', text !== '');

  const submit = async (): Promise<void> => {
    if (pending || variables.length === 0 || summary.overLimit) return;
    const sent = variables;
    // The pasted text leaves the panel's state now, whatever the answer.
    setText('');
    setPending(true);
    try {
      onImported(await importEnvironment(projectId, sent), sent.length);
    } catch (caught) {
      const noKey = isKeyMissing(caught);
      setKeyMissing(noKey);
      setError(
        `${environmentMessage(caught)} ${noKey ? 'Paste the file again once the key is set.' : 'Paste the file again to retry.'}`,
      );
    } finally {
      setPending(false);
    }
  };

  const lines: ReactNode[] = [];
  if (summary.names.length > 0) {
    lines.push(
      <FieldMessage key="found" tone="note">
        {summary.names.length === 1 ? '1 variable' : `${String(summary.names.length)} variables`} to
        import: <span className="mono text-ink-2">{summary.names.join(', ')}</span>
        {summary.replaced.length > 0 && (
          <>
            {' '}
            (replaces <span className="mono">{summary.replaced.join(', ')}</span>)
          </>
        )}
      </FieldMessage>,
    );
  }
  for (const skipped of summary.skipped) {
    lines.push(
      <FieldMessage key={`line-${String(skipped.line)}`} tone="warning">
        Line {skipped.line} skipped: {skipped.message}
      </FieldMessage>,
    );
  }
  if (summary.short.length > 0) {
    lines.push(
      <FieldMessage key="short" tone="warning">
        Too short to be hidden from logs: <span className="mono">{summary.short.join(', ')}</span>
      </FieldMessage>,
    );
  }
  if (summary.overLimit) {
    lines.push(
      <FieldMessage key="limit">
        A project holds at most {MAX_ENV_VARIABLES} variables: this import would make{' '}
        {summary.total}.
      </FieldMessage>,
    );
  }

  return (
    <form
      noValidate
      aria-label="Paste .env"
      onKeyDown={escapeCancels(onCancel, pending)}
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
      className="flex flex-col gap-3 p-4"
    >
      <div className="flex flex-col gap-1.5">
        <label htmlFor={fieldId} className="text-secondary font-medium text-ink-2">
          Contents of a .env file
        </label>
        <textarea
          id={fieldId}
          rows={6}
          disabled={pending}
          value={text}
          autoFocus
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="off"
          spellCheck={false}
          placeholder={'GZCTF_URL=http://localhost:8080\n# comments and export are understood'}
          aria-describedby={summaryId}
          onChange={(event) => {
            setText(event.target.value);
            setError(null);
            setKeyMissing(false);
          }}
          className={cx(VALUE_FIELD, 'border-line-strong')}
        />
        <div id={summaryId} aria-live="polite" className="flex flex-col gap-1">
          {lines}
          {error !== null && <FieldMessage>{error}</FieldMessage>}
        </div>
        {keyMissing && <EncryptionKeyHelp className="text-meta text-ink-2" />}
      </div>
      <div className="flex justify-end gap-2">
        <Button onClick={onCancel} disabled={pending} className="h-[34px] mobile:h-10">
          Cancel
        </Button>
        <Button
          variant="primary"
          type="submit"
          disabled={pending || variables.length === 0 || summary.overLimit}
          className="h-[34px] mobile:h-10"
        >
          {pending
            ? 'Importing…'
            : variables.length === 1
              ? 'Import 1 variable'
              : `Import ${String(variables.length)} variables`}
        </Button>
      </div>
    </form>
  );
}

/** Props of {@link VariableRow}. */
interface VariableRowProps {
  /** The variable. */
  variable: EnvironmentVariable;
  /** Current time, for "Updated 2 hours ago". */
  now: number;
  /** No other environment form is open. */
  canReplace: boolean;
  /** Opens the replace form. */
  onReplace: () => void;
  /** Asks to delete it. */
  onDelete: () => void;
  /** Registers the replace button, for focus. */
  replaceRef: (node: HTMLButtonElement | null) => void;
}

/**
 * A variable of the list: name, hidden or "Not set" value, when it was
 * saved, Replace and Delete.
 *
 * @param props - Variable, time and handlers.
 * @returns The row.
 */
function VariableRow({
  variable,
  now,
  canReplace,
  onReplace,
  onDelete,
  replaceRef,
}: VariableRowProps) {
  return (
    <div className="flex min-h-[52px] items-center gap-3 pr-2 pl-4">
      <div className="flex min-w-0 flex-1 items-center gap-3 mobile:flex-col mobile:items-start mobile:gap-0.5 mobile:py-2">
        <span
          title={variable.name}
          className="mono clip w-[180px] flex-none text-[13px] text-ink mobile:w-full"
        >
          {variable.name}
        </span>
        <span className="flex min-w-0 flex-1 items-center gap-2.5">
          {variable.set ? (
            <>
              <span className="v2-sr-only">Value hidden</span>
              <span aria-hidden="true" className="mono text-[13px] tracking-[1px] text-ink-2">
                ••••••••
              </span>
            </>
          ) : (
            <span className="text-secondary text-ink-3">Not set</span>
          )}
          <span className="clip text-meta text-ink-3">
            Updated {formatRelativeTime(variable.updatedAt, now)}
          </span>
        </span>
      </div>
      <PencilButton
        ref={replaceRef}
        variant="list"
        label={`Replace ${variable.name}`}
        disabled={!canReplace}
        onClick={onReplace}
      />
      <IconButton
        icon="trash"
        label={`Delete ${variable.name}`}
        onClick={onDelete}
        className="size-[30px]! mobile:size-10!"
      />
    </div>
  );
}

/** Where focus goes once a form or the confirmation closes: a toolbar button, or a row's Replace. */
type FocusTarget = { to: 'add' } | { to: 'paste' } | { to: 'row'; name: string };

/** Which form is open. */
type EnvForm = { kind: 'add' } | { kind: 'paste' } | { kind: 'replace'; name: string } | null;

/**
 * The Environment tab.
 *
 * @param props - The project.
 * @returns The tab's content.
 */
export function EnvironmentTab({ project }: { project: Project }) {
  const queryClient = useQueryClient();
  const list = useQuery(environmentQuery(project.id));
  const now = useNow();
  const [form, setForm] = useState<EnvForm>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState('');
  const addRef = useRef<HTMLButtonElement>(null);
  const pasteRef = useRef<HTMLButtonElement>(null);
  const replaceButtons = useRef(new Map<string, HTMLButtonElement>());
  const focusAfter = useRef<FocusTarget | null>(null);
  const variables = list.data ?? [];
  const existing = new Set(variables.map((variable) => variable.name));
  const full = variables.length >= MAX_ENV_VARIABLES;
  const missing = list.isLoadingError && isMissingRoute(list.error);

  useEffect(() => {
    const target = focusAfter.current;
    if (target === null) return;
    focusAfter.current = null;
    if (target.to === 'paste') pasteRef.current?.focus();
    else if (target.to === 'row')
      (replaceButtons.current.get(target.name) ?? addRef.current)?.focus();
    else addRef.current?.focus();
  });

  const remove = useMutation({
    mutationFn: (name: string) => deleteEnvironmentVariable(project.id, name),
    onSuccess: (_answer, name) => {
      queryClient.setQueryData<EnvironmentVariable[]>(
        settingsKeys.environment(project.id),
        (current) => current?.filter((entry) => entry.name !== name),
      );
      setDeleting(null);
      setAnnouncement(`${name} deleted.`);
      focusAfter.current = { to: 'add' };
    },
  });

  const closeForm = (focus: FocusTarget): void => {
    focusAfter.current = focus;
    setForm(null);
  };
  const saved = (variable: EnvironmentVariable): void => {
    queryClient.setQueryData<EnvironmentVariable[]>(
      settingsKeys.environment(project.id),
      (current) => upsert(current ?? [], variable),
    );
    setAnnouncement(`${variable.name} saved.`);
    closeForm(form?.kind === 'replace' ? { to: 'row', name: variable.name } : { to: 'add' });
  };

  let body: ReactNode = null;
  if (list.isPending) {
    body = (
      <div className="flex justify-center py-8">
        <Spinner size={18} tone="idle" label="Loading variables" />
      </div>
    );
  } else if (list.data !== undefined) {
    const formCard =
      form?.kind === 'add' ? (
        <ValueForm
          projectId={project.id}
          replacing={null}
          existing={existing}
          onSaved={saved}
          onCancel={() => {
            closeForm({ to: 'add' });
          }}
        />
      ) : form?.kind === 'paste' ? (
        <PastePanel
          projectId={project.id}
          existing={existing}
          onImported={(next, count) => {
            queryClient.setQueryData(settingsKeys.environment(project.id), next);
            setAnnouncement(
              count === 1 ? '1 variable imported.' : `${String(count)} variables imported.`,
            );
            closeForm({ to: 'paste' });
          }}
          onCancel={() => {
            closeForm({ to: 'paste' });
          }}
        />
      ) : null;
    body = (
      <>
        {formCard !== null && (
          <div className="rounded-card border border-line-strong bg-surface">{formCard}</div>
        )}
        {variables.length === 0 ? (
          formCard === null && (
            <p className="m-0 rounded-card border border-dashed border-line-strong px-4 py-5 text-center text-secondary text-ink-3">
              No variables yet. Add one, or paste the contents of a .env file.
            </p>
          )
        ) : (
          <ul
            aria-label="Variables"
            className="m-0 list-none overflow-hidden rounded-card border border-line bg-surface p-0"
          >
            {variables.map((variable) => (
              <li key={variable.name} className="border-b border-line last:border-b-0">
                {form?.kind === 'replace' && form.name === variable.name ? (
                  <ValueForm
                    projectId={project.id}
                    replacing={variable.name}
                    existing={existing}
                    onSaved={saved}
                    onCancel={() => {
                      closeForm({ to: 'row', name: variable.name });
                    }}
                  />
                ) : (
                  <VariableRow
                    variable={variable}
                    now={now}
                    canReplace={form === null}
                    onReplace={() => {
                      setForm({ kind: 'replace', name: variable.name });
                    }}
                    onDelete={() => {
                      remove.reset();
                      setDeleting(variable.name);
                    }}
                    replaceRef={(node) => {
                      if (node === null) replaceButtons.current.delete(variable.name);
                      else replaceButtons.current.set(variable.name, node);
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

  const count = variables.length === 1 ? '1 variable' : `${String(variables.length)} variables`;
  return (
    <TabScroll className="flex flex-col gap-[18px] pt-2 *:flex-none">
      <p className="m-0 text-ink-2">
        Variables for the agent, the scripts and the command cues of new sessions. Values are
        encrypted at rest and never shown after saving.
      </p>
      <div className="flex flex-wrap items-center gap-1">
        <span className="text-secondary text-ink-3">{list.data !== undefined ? count : ''}</span>
        <Button
          ref={pasteRef}
          icon="file"
          disabled={list.data === undefined || form !== null}
          onClick={() => {
            setForm({ kind: 'paste' });
          }}
          className="ml-auto h-[34px] mobile:h-10"
        >
          Paste .env
        </Button>
        <Button
          ref={addRef}
          icon="plus"
          disabled={list.data === undefined || form !== null || full}
          onClick={() => {
            setForm({ kind: 'add' });
          }}
          className="h-[34px] mobile:h-10"
        >
          Add variable
        </Button>
      </div>
      {full && (
        <FieldMessage tone="note">
          {MAX_ENV_VARIABLES} of {MAX_ENV_VARIABLES} variables: delete one to add another.
        </FieldMessage>
      )}
      {list.isError && (
        <div className="flex flex-col items-start gap-2 rounded-card border border-line px-4 py-4">
          <p role="alert" className="m-0 text-ink-2">
            {missing
              ? 'This server does not store environment variables yet.'
              : `Could not ${list.isRefetchError ? 'refresh' : 'load'} the variables: ${errorMessage(list.error)}`}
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
        Running sessions keep the values they started with. Restart a session to pick up a change.
      </p>
      <p role="status" className="v2-sr-only">
        {announcement}
      </p>
      <ConfirmDialog
        open={deleting !== null}
        title={`Delete ${deleting ?? 'variable'}?`}
        description="New sessions will not get it. Running sessions keep the value they started with."
        confirmLabel="Delete"
        pendingLabel="Deleting…"
        destructive
        pending={remove.isPending}
        error={remove.error}
        onConfirm={() => {
          if (deleting !== null) remove.mutate(deleting);
        }}
        onClose={() => {
          if (deleting !== null) focusAfter.current = { to: 'row', name: deleting };
          setDeleting(null);
        }}
      />
    </TabScroll>
  );
}
