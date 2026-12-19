import {
  MEMORY_KINDS,
  MEMORY_STATUSES,
  type MemoryAuthorKind,
  type MemoryKind,
  type MemoryListQuery,
  type MemoryStatus,
  type Project,
} from '@app/protocol';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useDeferredValue, useState } from 'react';
import { errorMessage } from '../../lib/http';
import { Button } from '../../ui/Button';
import { SearchField } from '../../ui/SearchField';
import { Spinner } from '../../ui/Spinner';
import { FieldMessage } from '../project-settings/layout';
import { MEMORY_KIND_LABELS, MEMORY_STATUS_LABELS } from './labels';
import { MemoryEntryRow } from './MemoryEntryRow';
import { memoryListQuery } from './queries';
import { SelectField } from './SelectField';

/** Filters of the browser; empty strings mean "all". */
interface Filters {
  q: string;
  projectId: string;
  kind: MemoryKind | '';
  status: MemoryStatus | '';
  author: MemoryAuthorKind | '';
}

/** Props of {@link MemoryBrowser}. */
export interface MemoryBrowserProps {
  /** The one project shown (project settings), or undefined for every readable project. */
  projectId?: string;
  /** Projects offered by the project filter, when there is no fixed project. */
  projects?: readonly Pick<Project, 'id' | 'name'>[];
  /** Whether the caller may change entries. */
  canManage: boolean;
  /** Clock for relative times (screenshots and tests freeze it). */
  now?: number;
}

/**
 * Search, filters and the list of memory entries, with the count of
 * proposals waiting for review in the same projects.
 *
 * @param props - Scope, projects for the filter and permissions.
 * @returns The browser.
 */
export function MemoryBrowser({ projectId, projects, canManage, now }: MemoryBrowserProps) {
  const [filters, setFilters] = useState<Filters>({
    q: '',
    projectId: '',
    kind: '',
    status: '',
    author: '',
  });
  const q = useDeferredValue(filters.q.trim());
  const query: MemoryListQuery = {
    ...(projectId !== undefined
      ? { projectId }
      : filters.projectId === ''
        ? {}
        : { projectId: filters.projectId }),
    ...(filters.kind === '' ? {} : { kind: filters.kind }),
    ...(filters.status === '' ? {} : { status: filters.status }),
    ...(filters.author === '' ? {} : { author: filters.author }),
    ...(q === '' ? {} : { q }),
  };
  const list = useQuery({ ...memoryListQuery(query), placeholderData: keepPreviousData });
  const set = (change: Partial<Filters>): void => {
    setFilters((current) => ({ ...current, ...change }));
  };
  const filtered =
    filters.q.trim() !== '' ||
    filters.projectId !== '' ||
    filters.kind !== '' ||
    filters.status !== '' ||
    filters.author !== '';
  const pending = list.data?.pendingCount ?? 0;
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <div className="flex min-h-7 flex-wrap items-center gap-2">
        {list.data !== undefined && (
          <p role="status" className="m-0 text-ui text-ink-2">
            {pending === 0
              ? 'No proposals to review.'
              : `${String(pending)} ${pending === 1 ? 'proposal' : 'proposals'} to review.`}
          </p>
        )}
        {pending > 0 && filters.status !== 'proposed' && (
          <Button
            variant="secondary"
            size="sm"
            touchTarget
            onClick={() => {
              set({ status: 'proposed' });
            }}
          >
            Review proposals
          </Button>
        )}
      </div>
      <section aria-label="Filters" className="flex flex-col gap-3">
        <SearchField
          label="Search memory"
          placeholder="Search memory"
          value={filters.q}
          onChange={(event) => {
            set({ q: event.currentTarget.value });
          }}
          className="mobile:min-h-10"
        />
        <div className="grid grid-cols-[repeat(auto-fill,minmax(160px,1fr))] items-start gap-3">
          {projectId === undefined && (
            <SelectField
              label="Project"
              value={filters.projectId}
              onChange={(value) => {
                set({ projectId: value });
              }}
            >
              <option value="">All projects</option>
              {(projects ?? []).map((project) => (
                <option key={project.id} value={project.id}>
                  {project.name}
                </option>
              ))}
            </SelectField>
          )}
          <SelectField
            label="Kind"
            value={filters.kind}
            onChange={(value) => {
              set({ kind: value as Filters['kind'] });
            }}
          >
            <option value="">All kinds</option>
            {MEMORY_KINDS.map((kind) => (
              <option key={kind} value={kind}>
                {MEMORY_KIND_LABELS[kind]}
              </option>
            ))}
          </SelectField>
          <SelectField
            label="Status"
            value={filters.status}
            onChange={(value) => {
              set({ status: value as Filters['status'] });
            }}
          >
            <option value="">All statuses</option>
            {MEMORY_STATUSES.map((status) => (
              <option key={status} value={status}>
                {MEMORY_STATUS_LABELS[status]}
              </option>
            ))}
          </SelectField>
          <SelectField
            label="Author"
            value={filters.author}
            onChange={(value) => {
              set({ author: value as Filters['author'] });
            }}
          >
            <option value="">Agents and people</option>
            <option value="agent">Agents</option>
            <option value="person">People</option>
          </SelectField>
        </div>
      </section>
      {list.data === undefined ? (
        list.isError ? (
          <FieldMessage>{errorMessage(list.error)}</FieldMessage>
        ) : (
          <div role="status" aria-label="Loading memory" className="flex justify-center py-8">
            <Spinner />
          </div>
        )
      ) : list.data.entries.length === 0 ? (
        <div className="flex flex-col items-center gap-1 py-8 text-center">
          <p className="m-0 text-ui text-ink">
            {filtered ? 'No entries match these filters.' : 'No memory yet.'}
          </p>
          {!filtered && (
            <p className="m-0 max-w-prose text-secondary text-ink-3">
              Agents add entries when the project's agent memory is on. Members can add them in the
              project's settings.
            </p>
          )}
        </div>
      ) : (
        <>
          <ul
            aria-label="Memory entries"
            className="m-0 min-w-0 list-none rounded-card bg-surface px-4"
            aria-busy={list.isFetching}
          >
            {list.data.entries.map((entry) => (
              <MemoryEntryRow
                key={`${entry.id}:${entry.updatedAt}`}
                entry={entry}
                showProject={projectId === undefined}
                canManage={canManage}
                {...(now === undefined ? {} : { now })}
              />
            ))}
          </ul>
          {list.data.truncated && (
            <p className="m-0 text-secondary text-ink-3">
              Showing the first {list.data.entries.length} entries. Narrow the filters to see the
              rest.
            </p>
          )}
        </>
      )}
      {list.isError && list.data !== undefined && (
        <FieldMessage>{errorMessage(list.error)}</FieldMessage>
      )}
    </div>
  );
}
