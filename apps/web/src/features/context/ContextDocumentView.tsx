import {
  ContextDocumentInputSchema,
  MAX_ALWAYS_INCLUDE_BYTES,
  MAX_CONTEXT_DOCUMENT_BYTES,
  utf8Bytes,
  type ContextDocument,
  type ContextDocumentInput,
} from '@app/protocol';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useId, useState } from 'react';
import { ApiRequestError, errorMessage } from '../../lib/http';
import { formatRelativeTime } from '../../lib/format';
import { Button } from '../../ui/Button';
import { Pill } from '../../ui/Pill';
import { SegmentedControl } from '../../ui/SegmentedControl';
import { SettingsRow } from '../../ui/SettingsRow';
import { Spinner } from '../../ui/Spinner';
import { Textarea } from '../../ui/Textarea';
import { TextField } from '../../ui/TextField';
import { Toggle } from '../../ui/Toggle';
import { ConfirmDialog } from '../project-settings/ConfirmDialog';
import { FieldMessage } from '../project-settings/layout';
import { projectsQuery } from '../projects/queries';
import { AgentText } from '../session/timeline/AgentText';
import { createContextDocument, deleteContextDocument, updateContextDocument } from './api';
import { parseTags, scopeText, sizeText } from './format';
import { CONTEXT_QUERY_KEY, contextDocumentQuery } from './queries';
import { VersionHistory } from './VersionHistory';

/** Props of {@link ContextDocumentView}. */
export interface ContextDocumentViewProps {
  /** Organization. */
  organizationId: string;
  /** The document, or null for a new one. */
  documentId: string | null;
  /** Whether the caller may edit. */
  canManage: boolean;
  /** Clock for relative times. */
  now: number | undefined;
  /** Back to the list. */
  onClose: () => void;
  /** A new document was saved. */
  onCreated: (id: string) => void;
}

/** What the editor holds. */
interface Draft {
  title: string;
  tags: string;
  scope: 'all' | 'projects';
  projectIds: string[];
  alwaysInclude: boolean;
  body: string;
  /** Version the draft was opened at; a save is refused if another landed since. */
  baseVersion: number | null;
}

const EMPTY: Draft = {
  title: '',
  tags: '',
  scope: 'all',
  projectIds: [],
  alwaysInclude: false,
  body: '',
  baseVersion: null,
};

/**
 * The editor's state for a saved document.
 *
 * @param document - Document.
 * @returns Its draft.
 */
function draftOf(document: ContextDocument): Draft {
  return {
    title: document.title,
    tags: document.tags.join(', '),
    scope: document.scope.kind,
    projectIds:
      document.scope.kind === 'projects'
        ? document.scope.projects.map((project) => project.id)
        : [],
    alwaysInclude: document.alwaysInclude,
    body: document.body,
    baseVersion: document.version,
  };
}

/**
 * The input a draft makes.
 *
 * @param draft - Draft.
 * @returns The document as the API takes it (not yet validated).
 */
function inputOf(draft: Draft): ContextDocumentInput {
  return {
    title: draft.title,
    body: draft.body,
    tags: parseTags(draft.tags),
    scope:
      draft.scope === 'all' ? { kind: 'all' } : { kind: 'projects', projectIds: draft.projectIds },
    alwaysInclude: draft.alwaysInclude,
  };
}

/**
 * A document read-only: its fields and its rendered Markdown.
 *
 * @param props - Document and clock.
 * @returns The view.
 */
function ReadOnly({ document, now }: { document: ContextDocument; now: number | undefined }) {
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <div className="flex flex-wrap items-center gap-1.5">
        <h3 className="m-0 text-[17px] font-semibold [overflow-wrap:anywhere]">{document.title}</h3>
        {document.alwaysInclude && <Pill>Always included</Pill>}
        {document.tags.map((tag) => (
          <Pill key={tag}>{tag}</Pill>
        ))}
      </div>
      <p className="m-0 text-meta text-ink-3">
        {scopeText(document.scope)} · Version {document.version} · Edited{' '}
        {formatRelativeTime(document.updatedAt, now)} by{' '}
        {document.updatedBy.name ?? 'a deleted account'}
      </p>
      <div className="min-w-0 rounded-card bg-surface px-4 py-3">
        <AgentText text={document.body} />
      </div>
    </div>
  );
}

/**
 * One document: an editor with a preview for admins, a read-only view for
 * members, and its version history.
 *
 * @param props - Document, permissions and handlers.
 * @returns The view.
 */
export function ContextDocumentView({
  organizationId,
  documentId,
  canManage,
  now,
  onClose,
  onCreated,
}: ContextDocumentViewProps) {
  const client = useQueryClient();
  const query = useQuery({
    ...contextDocumentQuery(organizationId, documentId ?? 'new'),
    enabled: documentId !== null,
  });
  const projects = useQuery({ ...projectsQuery(organizationId), enabled: canManage });
  const [draft, setDraft] = useState<Draft | null>(documentId === null ? EMPTY : null);
  const [mode, setMode] = useState<'write' | 'preview'>('write');
  const [touched, setTouched] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const scopeLabelId = useId();
  const refresh = () => client.invalidateQueries({ queryKey: CONTEXT_QUERY_KEY });
  const save = useMutation({
    mutationFn: ({
      input,
      baseVersion,
    }: {
      input: ContextDocumentInput;
      baseVersion: number | null;
    }) =>
      documentId === null || baseVersion === null
        ? createContextDocument(organizationId, input)
        : updateContextDocument(organizationId, documentId, input, baseVersion),
    onSuccess: async (saved) => {
      client.setQueryData(contextDocumentQuery(organizationId, saved.id).queryKey, saved);
      setDraft(draftOf(saved));
      setTouched(false);
      await refresh();
      if (documentId === null) onCreated(saved.id);
    },
  });
  const remove = useMutation({
    mutationFn: () => deleteContextDocument(organizationId, documentId ?? ''),
    onSuccess: async () => {
      await refresh();
      onClose();
    },
  });
  const back = (
    <Button icon="arrow-left" size="sm" touchTarget className="-ml-2 self-start" onClick={onClose}>
      All documents
    </Button>
  );
  if (documentId !== null && query.data === undefined) {
    return (
      <div className="flex flex-col gap-3">
        {back}
        {query.isError ? (
          <FieldMessage>{errorMessage(query.error)}</FieldMessage>
        ) : (
          <div role="status" aria-label="Loading the document" className="flex justify-center py-8">
            <Spinner />
          </div>
        )}
      </div>
    );
  }
  const document = query.data;
  if (!canManage && document !== undefined) {
    return (
      <div className="flex min-w-0 flex-col gap-5">
        {back}
        <ReadOnly document={document} now={now} />
        <VersionHistory
          organizationId={organizationId}
          document={document}
          canManage={false}
          now={now}
        />
      </div>
    );
  }
  const current = draft ?? (document === undefined ? EMPTY : draftOf(document));
  const set = (change: Partial<Draft>): void => {
    setDraft({ ...current, ...change });
  };
  const input = inputOf(current);
  const valid = ContextDocumentInputSchema.safeParse(input);
  const limit = current.alwaysInclude ? MAX_ALWAYS_INCLUDE_BYTES : MAX_CONTEXT_DOCUMENT_BYTES;
  const bytes = utf8Bytes(current.body);
  const conflict = save.error instanceof ApiRequestError && save.error.status === 409;
  return (
    <div className="flex min-w-0 flex-col gap-5">
      {back}
      <form
        aria-label={document === undefined ? 'New document' : `Edit ${document.title}`}
        className="flex min-w-0 flex-col gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          setTouched(true);
          // The draft's own base version: a refetch of a newer one must not hide the conflict.
          if (valid.success) save.mutate({ input: valid.data, baseVersion: current.baseVersion });
        }}
      >
        {/* Locked while a save runs: an edit made meanwhile would be replaced by the answer. */}
        <fieldset
          disabled={save.isPending}
          className="m-0 flex min-w-0 flex-col gap-4 border-0 p-0"
        >
          <TextField
            label="Title"
            value={current.title}
            maxLength={120}
            onChange={(event) => {
              set({ title: event.currentTarget.value });
            }}
          />
          <TextField
            label="Tags"
            hint="Separate tags with commas."
            placeholder="architecture, runbook"
            value={current.tags}
            onChange={(event) => {
              set({ tags: event.currentTarget.value });
            }}
          />
          <div className="flex flex-col gap-2">
            <span id={scopeLabelId} className="text-secondary font-medium text-ink-2">
              Projects
            </span>
            <SegmentedControl
              label="Projects"
              semantics="radio"
              value={current.scope}
              options={[
                { value: 'all', label: 'All projects' },
                { value: 'projects', label: 'Selected projects' },
              ]}
              onChange={(scope) => {
                set({ scope });
              }}
              className="self-start"
            />
            {current.scope === 'projects' && (
              <fieldset
                aria-labelledby={scopeLabelId}
                className="m-0 flex flex-col gap-1 rounded-card border-0 bg-surface px-4 py-2.5"
              >
                {(projects.data ?? []).length === 0 && (
                  <p className="m-0 text-secondary text-ink-3">No projects yet.</p>
                )}
                {(projects.data ?? []).map((project) => (
                  <label
                    key={project.id}
                    className="flex items-center gap-2 text-ui text-ink mobile:min-h-10"
                  >
                    <input
                      type="checkbox"
                      checked={current.projectIds.includes(project.id)}
                      onChange={(event) => {
                        set({
                          projectIds: event.currentTarget.checked
                            ? [...current.projectIds, project.id]
                            : current.projectIds.filter((id) => id !== project.id),
                        });
                      }}
                    />
                    {project.name}
                  </label>
                ))}
              </fieldset>
            )}
          </div>
          <SettingsRow
            label="Always include in new sessions"
            description={`Agents get every title, and the full text of always-included documents (up to ${sizeText(MAX_ALWAYS_INCLUDE_BYTES)}). They read the others when they need them.`}
            className="rounded-card border-b-0 bg-surface px-4"
            control={({ labelId, descriptionId }) => (
              <Toggle
                aria-labelledby={labelId}
                aria-describedby={descriptionId}
                checked={current.alwaysInclude}
                onCheckedChange={(alwaysInclude) => {
                  set({ alwaysInclude });
                }}
                touchTarget
              />
            )}
          />
          <div className="flex flex-col gap-2">
            <SegmentedControl
              label="Document"
              value={mode}
              options={[
                { value: 'write', label: 'Write' },
                { value: 'preview', label: 'Preview' },
              ]}
              onChange={setMode}
              className="self-start"
            />
            {mode === 'write' ? (
              <Textarea
                label="Markdown"
                hideLabel
                className="mono"
                value={current.body}
                rows={16}
                onChange={(event) => {
                  set({ body: event.currentTarget.value });
                }}
              />
            ) : (
              <div className="min-h-40 min-w-0 rounded-card bg-surface px-4 py-3">
                {current.body.trim() === '' ? (
                  <p className="m-0 text-ink-3">Nothing to preview.</p>
                ) : (
                  <AgentText text={current.body} />
                )}
              </div>
            )}
            <p
              className={
                bytes > limit ? 'm-0 text-meta text-destructive' : 'm-0 text-meta text-ink-3'
              }
            >
              {sizeText(bytes)} of {sizeText(limit)}
            </p>
          </div>
          {touched && !valid.success && (
            <FieldMessage>{valid.error.issues[0]?.message}</FieldMessage>
          )}
          {save.isError && (
            <FieldMessage>
              {errorMessage(save.error)}
              {conflict && (
                <>
                  {' '}
                  <Button
                    size="xs"
                    onClick={() => {
                      setDraft(null);
                      save.reset();
                      void refresh();
                    }}
                  >
                    Reload
                  </Button>
                </>
              )}
            </FieldMessage>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <Button type="submit" variant="primary" touchTarget disabled={save.isPending}>
              {save.isPending ? 'Saving' : document === undefined ? 'Create document' : 'Save'}
            </Button>
            <Button variant="secondary" touchTarget onClick={onClose}>
              Cancel
            </Button>
            {document !== undefined && (
              <Button
                icon="trash"
                touchTarget
                className="ml-auto"
                onClick={() => {
                  setConfirmingDelete(true);
                }}
              >
                Delete
              </Button>
            )}
          </div>
        </fieldset>
      </form>
      {document !== undefined && (
        <VersionHistory
          organizationId={organizationId}
          document={document}
          canManage
          now={now}
          onRestored={(restored) => {
            setDraft(draftOf(restored));
          }}
        />
      )}
      <ConfirmDialog
        open={confirmingDelete}
        title={`Delete ${document?.title ?? 'this document'}?`}
        description="The document and its history are deleted. Agents stop getting it."
        confirmLabel="Delete"
        pendingLabel="Deleting"
        destructive
        pending={remove.isPending}
        error={remove.error}
        onConfirm={() => {
          remove.mutate();
        }}
        onClose={() => {
          setConfirmingDelete(false);
          remove.reset();
        }}
      />
    </div>
  );
}
