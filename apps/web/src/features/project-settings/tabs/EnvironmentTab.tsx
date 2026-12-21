import { MAX_ENV_VARIABLES, type EnvironmentVariable, type Project } from '@app/protocol';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { formatRelativeTime } from '../../../lib/format';
import { errorMessage } from '../../../lib/http';
import { useNow } from '../../../lib/use-now';
import { InheritedField } from '../../../ui/InheritedField';
import { Button } from '../../../ui/Button';
import { cx } from '../../../ui/cx';
import { IconButton } from '../../../ui/IconButton';
import { Spinner } from '../../../ui/Spinner';
import {
  deleteEnvironmentVariable,
  importEnvironment,
  isMissingRoute,
  putEnvironmentVariable,
} from '../api';
import { ConfirmDialog } from '../ConfirmDialog';
import { PencilButton } from '../controls';
import { EncryptionKeyHelp } from '../EncryptionKeyHelp';
import { readPaste } from '../environment-form';
import {
  environmentMessage,
  escapeCancels,
  isKeyMissing,
  VALUE_FIELD,
} from '../environment-fields';
import { ValueForm } from '../EnvironmentValueForm';
import { FieldMessage, TabScroll } from '../layout';
import { useOrganizationSecretsLink } from '../inherited';
import { environmentQuery, inheritedEnvironmentQuery, settingsKeys } from '../queries';
import { useUnsavedChanges } from '../unsaved-changes';

/*
 * The Environment tab (docs/protocol.md "Environment"): the project's
 * variables by name, with whether a value is set and when it changed. A
 * value is write-only: typed into a field that is never prefilled, sent
 * once and cleared at once, never shown again (no reveal control). It is
 * sent with a plain request, not as a mutation's variables (which the
 * query client keeps), and never put in the URL, storage or a log.
 */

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
  /** Whether the user manages the project environment. */
  canManage: boolean;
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
  canManage,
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
      {canManage && (
        <>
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
        </>
      )}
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
export function EnvironmentTab({
  project,
  canManage = true,
}: {
  project: Project;
  canManage?: boolean;
}) {
  const queryClient = useQueryClient();
  const list = useQuery(environmentQuery(project.id));
  const inherited = useQuery(inheritedEnvironmentQuery(project));
  const secretsLink = useOrganizationSecretsLink();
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
      canManage && form?.kind === 'add' ? (
        <ValueForm
          save={(name, input) => putEnvironmentVariable(project.id, name, input)}
          allowReferences={project.organizationId !== undefined}
          replacing={null}
          existing={existing}
          onSaved={saved}
          onCancel={() => {
            closeForm({ to: 'add' });
          }}
        />
      ) : canManage && form?.kind === 'paste' ? (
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
              No project variables yet.
            </p>
          )
        ) : (
          <ul
            aria-label="Variables"
            className="m-0 list-none overflow-hidden rounded-card border border-line bg-surface p-0"
          >
            {variables.map((variable) => (
              <li key={variable.name} className="border-b border-line last:border-b-0">
                {canManage && form?.kind === 'replace' && form.name === variable.name ? (
                  <ValueForm
                    save={(name, input) => putEnvironmentVariable(project.id, name, input)}
                    allowReferences={project.organizationId !== undefined}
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
                    canManage={canManage}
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
        {canManage && (
          <>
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
          </>
        )}
      </div>
      {canManage && full && (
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
      {inherited.isError && !isMissingRoute(inherited.error) && (
        <FieldMessage>
          Could not load inherited variables. {errorMessage(inherited.error)}
        </FieldMessage>
      )}
      {inherited.data !== undefined && inherited.data.length > 0 && (
        <section aria-labelledby="inherited-environment-heading" className="flex flex-col gap-2">
          <h3 id="inherited-environment-heading" className="m-0 text-[15px] font-semibold">
            Inherited from the organization
          </h3>
          <InheritedField
            source={{ label: 'Organization variables', link: secretsLink }}
            overridden={false}
          />
          <ul className="m-0 list-none overflow-hidden rounded-card border border-line bg-surface p-0">
            {inherited.data.map((variable) => (
              <li
                key={variable.name}
                className="flex items-center justify-between gap-3 border-b border-line px-4 py-2.5 last:border-b-0"
              >
                <span className="mono min-w-0 [overflow-wrap:anywhere]">{variable.name}</span>
                <span className="text-secondary text-ink-3">
                  {existing.has(variable.name)
                    ? 'Overridden by project'
                    : variable.set
                      ? 'Set'
                      : 'Not set'}
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}
      <p className="m-0 text-secondary text-ink-3">
        Running sessions keep the values they started with. Restart a session to pick up a change.
      </p>
      <p role="status" className="v2-sr-only">
        {announcement}
      </p>
      <ConfirmDialog
        open={canManage && deleting !== null}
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
