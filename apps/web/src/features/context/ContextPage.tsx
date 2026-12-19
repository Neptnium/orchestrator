import type { ContextDocumentSummary } from '@app/protocol';
import { useQuery } from '@tanstack/react-query';
import { useId, useState } from 'react';
import { errorMessage } from '../../lib/http';
import { formatRelativeTime } from '../../lib/format';
import { Button } from '../../ui/Button';
import { Pill } from '../../ui/Pill';
import { SearchField } from '../../ui/SearchField';
import { Spinner } from '../../ui/Spinner';
import { meQuery } from '../auth/queries';
import { InstanceSettingsLayout } from '../instance-settings/InstanceSettingsLayout';
import { useOrganizationAccess } from '../organizations/access';
import { FieldMessage } from '../project-settings/layout';
import { ContextDocumentView } from './ContextDocumentView';
import { scopeText, sizeText } from './format';
import { contextListQuery } from './queries';

/** Which view the page shows. */
type View = { kind: 'list' } | { kind: 'document'; id: string } | { kind: 'new' };

/** Props of {@link ContextPage}. */
export interface ContextPageProps {
  /** Clock for relative times (screenshots and tests freeze it). */
  now?: number;
}

/**
 * One document in the list.
 *
 * @param props - Document, clock and open handler.
 * @returns The row.
 */
function DocumentRow({
  document,
  now,
  onOpen,
}: {
  document: ContextDocumentSummary;
  now: number | undefined;
  onOpen: () => void;
}) {
  const titleId = useId();
  const editor = document.updatedBy.name ?? 'a deleted account';
  return (
    <li
      aria-labelledby={titleId}
      className="flex min-w-0 flex-col gap-1 border-b border-line py-2.5 last:border-b-0"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        <button
          type="button"
          id={titleId}
          onClick={onOpen}
          className="min-w-0 rounded-control border-0 bg-transparent p-0 text-left text-ui font-medium text-ink [overflow-wrap:anywhere] hover:underline mobile:min-h-10"
        >
          {document.title}
        </button>
        {document.alwaysInclude && <Pill>Always included</Pill>}
        {document.tags.map((tag) => (
          <Pill key={tag}>{tag}</Pill>
        ))}
      </div>
      <p className="m-0 text-meta text-ink-3 [overflow-wrap:anywhere]">
        {[
          scopeText(document.scope),
          sizeText(document.bytes),
          `${String(document.readsThisWeek)} ${document.readsThisWeek === 1 ? 'read' : 'reads'} this week`,
          `Edited ${formatRelativeTime(document.updatedAt, now)} by ${editor}`,
        ].join(' · ')}
      </p>
    </li>
  );
}

/**
 * The list of documents with a client-side filter.
 *
 * @param props - Organization, permissions, clock and handlers.
 * @returns The list.
 */
function DocumentList({
  organizationId,
  canManage,
  now,
  onOpen,
  onNew,
}: {
  organizationId: string;
  canManage: boolean;
  now: number | undefined;
  onOpen: (id: string) => void;
  onNew: () => void;
}) {
  const [filter, setFilter] = useState('');
  const query = useQuery(contextListQuery(organizationId));
  if (query.data === undefined) {
    return query.isError ? (
      <FieldMessage>{errorMessage(query.error)}</FieldMessage>
    ) : (
      <div role="status" aria-label="Loading documents" className="flex justify-center py-8">
        <Spinner />
      </div>
    );
  }
  const term = filter.trim().toLowerCase();
  const documents = query.data.documents.filter(
    (document) =>
      term === '' ||
      document.title.toLowerCase().includes(term) ||
      document.tags.some((tag) => tag.toLowerCase().includes(term)),
  );
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <div className="flex flex-wrap items-center gap-3">
        <SearchField
          label="Search documents"
          placeholder="Search documents"
          value={filter}
          onChange={(event) => {
            setFilter(event.currentTarget.value);
          }}
          className="min-w-0 flex-1 mobile:min-h-10"
        />
        {canManage && (
          <Button variant="primary" icon="plus" touchTarget onClick={onNew}>
            New document
          </Button>
        )}
      </div>
      {query.data.documents.length === 0 ? (
        <div className="flex flex-col items-center gap-1 py-8 text-center">
          <p className="m-0 text-ui text-ink">No documents yet.</p>
          <p className="m-0 max-w-prose text-secondary text-ink-3">
            {canManage
              ? 'Add architecture notes, conventions or runbooks that every agent should be able to read.'
              : 'Organization admins add the documents agents can read here.'}
          </p>
        </div>
      ) : documents.length === 0 ? (
        <p className="m-0 py-6 text-center text-ink-3">No documents match.</p>
      ) : (
        <ul
          aria-label="Context documents"
          className="m-0 min-w-0 list-none rounded-card bg-surface px-4"
        >
          {documents.map((document) => (
            <DocumentRow
              key={document.id}
              document={document}
              now={now}
              onOpen={() => {
                onOpen(document.id);
              }}
            />
          ))}
        </ul>
      )}
    </div>
  );
}

/**
 * `/settings/context`: the organization's reference documents for agents.
 * Admins edit; members read.
 *
 * @param props - Optional clock.
 * @returns The settings page.
 */
export function ContextPage({ now }: ContextPageProps) {
  const { data: me } = useQuery(meQuery());
  const organizationId = me?.currentOrganization?.id;
  const access = useOrganizationAccess(undefined);
  const [view, setView] = useState<View>({ kind: 'list' });
  const allowed = organizationId !== undefined && access('organization.context.read') === null;
  const canManage = access('organization.context.manage') === null;
  return (
    <InstanceSettingsLayout
      title="Context"
      description={
        allowed && view.kind === 'list'
          ? 'Reference documents every agent can read. New sessions get the titles, and the full text of documents marked always included.'
          : undefined
      }
    >
      {!allowed ? (
        <p role="status" className="m-0 text-ink-2">
          Organization member access is required.
        </p>
      ) : view.kind === 'list' ? (
        <DocumentList
          organizationId={organizationId}
          canManage={canManage}
          now={now}
          onOpen={(id) => {
            setView({ kind: 'document', id });
          }}
          onNew={() => {
            setView({ kind: 'new' });
          }}
        />
      ) : (
        <ContextDocumentView
          key={view.kind === 'new' ? 'new' : view.id}
          organizationId={organizationId}
          documentId={view.kind === 'new' ? null : view.id}
          canManage={canManage}
          now={now}
          onClose={() => {
            setView({ kind: 'list' });
          }}
          onCreated={(id) => {
            setView({ kind: 'document', id });
          }}
        />
      )}
    </InstanceSettingsLayout>
  );
}
