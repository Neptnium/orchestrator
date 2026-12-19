import { useSessionAccess } from '../../lib/session-access';
import { ArtifactPreview } from '../artifacts/ArtifactPreview';
import { useOrganizationAccess } from '../organizations/access';
import {
  sessionDisplayTitle,
  type Artifact,
  type ArtifactListQuery,
  type Project,
} from '@app/protocol';
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import { formatDateTime } from '../../lib/format';
import { subscribeSessionEvents } from '../../lib/session-event-signal';
import { Button } from '../../ui/Button';
import { Icon } from '../../ui/Icon';
import { SearchField } from '../../ui/SearchField';
import { archivedSessionsQuery, scopeSessionsQuery } from '../projects/queries';
import { formatBytes } from '../session/panels/files/file-kinds';
import { artifactDownloadPath, fetchArtifacts } from './api';
import { artifactIcon } from './format';
import { ChoiceMenu, LoadError, Loading, PageLayout } from './PageLayout';

function ArtifactRow({
  artifact,
  sessionName,
  compact,
  canDownload,
  onPreview,
}: {
  canDownload: boolean;
  artifact: Artifact;
  onPreview?: () => void;
  sessionName?: string;
  compact: boolean;
}) {
  const { id, name, mediaType, sessionId, size, createdAt } = artifact;
  return (
    <li
      className={
        compact
          ? 'flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-line py-2.5'
          : 'grid min-h-14 min-w-0 grid-cols-[minmax(0,2fr)_minmax(0,1.3fr)_minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1 border-b border-line py-2.5 mobile:grid-cols-[minmax(0,1fr)_auto] mobile:rounded-card mobile:border mobile:bg-surface mobile:p-3.5'
      }
    >
      <div
        className={
          compact ? 'flex min-w-0 flex-1 items-center gap-2.5' : 'flex min-w-0 items-center gap-2.5'
        }
      >
        <Icon name={artifactIcon(mediaType)} className="shrink-0 text-ink-3" />
        <div className="min-w-0">
          <p className="clip text-ui font-medium" title={name}>
            {name}
          </p>
          <div className="flex min-w-0 gap-2 text-meta text-ink-3">
            <span className="clip" title={mediaType}>
              {mediaType}
            </span>
            <span className="num shrink-0">{formatBytes(size)}</span>
          </div>
        </div>
      </div>
      {!compact && (
        <Link
          to="/sessions/$sessionId"
          params={{ sessionId }}
          className="clip flex min-w-0 items-center rounded-control text-secondary text-ink-2 hover:underline mobile:col-start-1 mobile:row-start-2 mobile:min-h-10"
        >
          <span className="clip" title={sessionName}>
            {sessionName ?? `Session ${sessionId.slice(-8)}`}
          </span>
        </Link>
      )}
      <time
        dateTime={createdAt}
        className={
          compact
            ? 'order-last w-full pl-[26px] text-meta text-ink-3'
            : 'clip text-secondary text-ink-3 mobile:col-start-1 mobile:row-start-3'
        }
        title={formatDateTime(createdAt)}
      >
        {formatDateTime(createdAt)}
      </time>
      {onPreview && (
        <Button size="sm" touchTarget aria-label={`Preview ${name}`} onClick={onPreview}>
          Preview
        </Button>
      )}
      {canDownload && (
        <a
          href={artifactDownloadPath(id)}
          download={name}
          aria-label={`Download ${name}`}
          className="hov inline-flex min-h-[34px] shrink-0 items-center gap-1.5 rounded-control px-2.5 text-ui text-ink-2 mobile:col-start-2 mobile:row-start-1 mobile:min-h-10"
        >
          Download
        </a>
      )}
    </li>
  );
}

function ArtifactList({
  projectId,
  sessionId,
  name = '',
  sessionNames,
  compact = false,
  canDownload,
}: {
  canDownload: boolean;
  projectId?: ArtifactListQuery['projectId'];
  sessionId?: string;
  name?: string;
  sessionNames?: ReadonlyMap<string, string>;
  compact?: boolean;
}) {
  const [preview, setPreview] = useState<Artifact>();
  const query = useInfiniteQuery({
    queryKey: ['artifacts', projectId ?? null, sessionId ?? null],
    queryFn: ({ pageParam }) => fetchArtifacts({ projectId, sessionId, before: pageParam }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page, _pages, _before, cursors) => {
      const cursor = page.hasMore ? page.artifacts.at(-1)?.id : undefined;
      return cursors.includes(cursor) ? undefined : cursor;
    },
    retry: false,
  });
  const assets = query.data?.pages.flatMap((page) => page.artifacts) ?? [];
  const search = name.trim().toLocaleLowerCase();
  const shown = assets.filter(({ name }) => name.toLocaleLowerCase().includes(search));

  const { fetchNextPage, hasNextPage, isError, isFetching } = query;
  const searchingOlder = search !== '' && hasNextPage && !isError;
  const pageCount = query.data?.pages.length ?? 0;
  useEffect(() => {
    if (!searchingOlder || isFetching) return;
    // The API filters by scope only. Search each metadata page, stopping
    // when the user clears the search or a page fails.
    const timer = setTimeout(
      () => {
        void fetchNextPage();
      },
      pageCount === 1 ? 250 : 0,
    );
    return () => {
      clearTimeout(timer);
    };
  }, [fetchNextPage, isFetching, pageCount, searchingOlder]);

  return (
    <>
      {query.isPending && <Loading label="Loading artifacts" />}
      {query.isError && (
        <LoadError
          error={query.error}
          feature="Artifacts"
          retry={() => void (query.isFetchNextPageError ? query.fetchNextPage() : query.refetch())}
        />
      )}
      {query.isSuccess && shown.length === 0 && !searchingOlder && (
        <p className="py-4 text-secondary text-ink-3" role="status">
          {search === ''
            ? 'Artifacts are files that sessions save for you to download.'
            : 'No artifacts match this filename.'}
        </p>
      )}
      {shown.length > 0 && (
        <ul aria-label="Artifacts" className={compact ? '' : 'mobile:grid mobile:gap-2'}>
          {shown.map((artifact) => (
            <ArtifactRow
              key={artifact.id}
              artifact={artifact}
              sessionName={sessionNames?.get(artifact.sessionId)}
              compact={compact}
              canDownload={canDownload}
              onPreview={
                compact
                  ? () => {
                      setPreview(artifact);
                    }
                  : undefined
              }
            />
          ))}
        </ul>
      )}
      {preview && (
        <ArtifactPreview
          key={preview.id}
          artifact={preview}
          canDownload={canDownload}
          onClose={() => {
            setPreview(undefined);
          }}
        />
      )}
      {searchingOlder && <Loading label="Searching older artifacts" />}
      {hasNextPage && search === '' && !query.isFetchNextPageError && (
        <Button
          className="mt-2 mobile:min-h-10"
          disabled={query.isFetching}
          onClick={() => void query.fetchNextPage()}
        >
          {query.isFetchingNextPage ? 'Loading older artifacts…' : 'Load older artifacts'}
        </Button>
      )}
    </>
  );
}

function ProjectArtifacts({ project }: { project: Project }) {
  const canDownload =
    useOrganizationAccess(project.organizationId)('session.artifacts.download') === null;
  const [session, setSession] = useState('all');
  const [name, setName] = useState('');
  const active = useQuery(scopeSessionsQuery(project.id));
  const archived = useQuery(archivedSessionsQuery(project.id));
  const sessions = new Map(
    [...(active.data ?? []), ...(archived.data ?? [])].map((item) => [
      item.id,
      sessionDisplayTitle(item),
    ]),
  );
  const items = [...sessions]
    .map(([value, label]) => ({ value, label }))
    .sort((a, b) => a.label.localeCompare(b.label));
  return (
    <>
      <div className="mb-3 flex flex-wrap items-center gap-2 border-b border-line pb-3">
        <Link
          to="/artifact-catalog"
          search={{ projectId: project.id, sessionId: session === 'all' ? undefined : session }}
          className="hov inline-flex min-h-[34px] items-center gap-1.5 rounded-control px-2.5 text-secondary mobile:min-h-10"
        >
          <Icon name="artifacts" size={14} />
          Browse catalog
        </Link>
        <ChoiceMenu
          label="Session"
          value={session}
          items={[{ value: 'all', label: 'All sessions' }, ...items]}
          onSelect={setSession}
        />
        <SearchField
          label="Filter artifacts by name"
          placeholder="Filter by name"
          value={name}
          onChange={(event) => {
            setName(event.target.value);
          }}
          className="max-w-full mobile:min-h-10 mobile:w-full"
        />
      </div>
      {active.isError && (
        <LoadError
          error={active.error}
          feature="Session filters"
          retry={() => void active.refetch()}
        />
      )}
      {archived.isError && (
        <LoadError
          error={archived.error}
          feature="Archived session filters"
          retry={() => void archived.refetch()}
        />
      )}
      {(active.isPending || archived.isPending) && <Loading label="Loading session filters" />}
      <ArtifactList
        canDownload={canDownload}
        projectId={project.id}
        sessionId={session === 'all' ? undefined : session}
        name={name}
        sessionNames={sessions}
      />
    </>
  );
}

/**
 * Sidebar destination for a project's saved files.
 * @returns The project artifact page.
 */
export function ArtifactsPage() {
  return (
    <PageLayout title="Artifacts">
      {(project) => <ProjectArtifacts key={project.id} project={project} />}
    </PageLayout>
  );
}

/**
 * Session-panel listing refreshed when the session announces an artifact.
 * @param props - Session id.
 * @returns The session artifact list.
 */
export function SessionArtifacts({ sessionId }: { sessionId: string }) {
  const canDownload = useSessionAccess()('session.artifacts.download') === null;
  const client = useQueryClient();
  useEffect(
    () =>
      subscribeSessionEvents(sessionId, (events) => {
        if (events.some(({ type }) => type === 'artifact.created')) {
          void client.invalidateQueries({ queryKey: ['artifacts'] });
        }
      }),
    [sessionId, client],
  );

  return (
    <section aria-label="Session artifacts" className="min-w-0">
      <ArtifactList sessionId={sessionId} compact canDownload={canDownload} />
    </section>
  );
}
