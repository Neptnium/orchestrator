import {
  ARTIFACT_CATALOG_PATH,
  ArtifactCatalogPageSchema,
  ArtifactSchema,
  MAX_ARTIFACT_NAME_LENGTH,
  SessionSummarySchema,
  sessionDisplayTitle,
  type CatalogArtifact,
  type ProjectScope,
} from '@app/protocol';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import { formatDateTime } from '../../lib/format';
import { apiJson, errorMessage } from '../../lib/http';
import { ContentPanel } from '../../shell/ContentPanel';
import { TopBar } from '../../shell/TopBar';
import { Button } from '../../ui/Button';
import { cx } from '../../ui/cx';
import { Icon } from '../../ui/Icon';
import { Modal } from '../../ui/Modal';
import { SearchField } from '../../ui/SearchField';
import { artifactIcon } from '../automations/format';
import { ChoiceMenu, Loading } from '../automations/PageLayout';
import { useCurrentOrganization, useOrganizationAccess } from '../organizations/access';
import { useProjects } from '../projects/queries';
import { formatBytes } from '../session/panels/files/file-kinds';
import { ArtifactImage, ArtifactPreview } from './ArtifactPreview';

const SEARCH_DEBOUNCE_MS = 250;

const formats = [
  { value: '', label: 'All types' },
  { value: 'image/*', label: 'Images' },
  { value: 'text/html', label: 'HTML' },
  { value: 'text/markdown', label: 'Markdown' },
  { value: 'text/*', label: 'Text formats' },
  { value: 'application/pdf', label: 'PDF' },
];

function source(artifact: CatalogArtifact) {
  return `${artifact.projectName ?? 'No project'} · ${artifact.sessionName}`;
}

function ArtifactCard({
  artifact,
  gallery,
  canDownload,
  onOpen,
}: {
  artifact: CatalogArtifact;
  gallery: boolean;
  canDownload: boolean;
  onOpen: () => void;
}) {
  return (
    <li className="min-w-0">
      <button
        type="button"
        onClick={onOpen}
        aria-label={`Preview ${artifact.name}`}
        title={`${artifact.name} · ${source(artifact)}`}
        className={cx(
          'hov w-full min-w-0 rounded-card border border-line bg-surface text-left',
          gallery ? 'block overflow-hidden' : 'flex min-h-12 items-center gap-3 px-3 py-2',
        )}
      >
        {gallery ? (
          <span className="block aspect-video border-b border-line bg-panel">
            <ArtifactImage artifact={artifact} canDownload={canDownload} thumbnail />
          </span>
        ) : (
          <Icon name={artifactIcon(artifact.mediaType)} className="shrink-0 text-ink-3" size={14} />
        )}
        <span className={cx('block min-w-0 flex-1', gallery && 'px-3 py-2.5')}>
          <span className="block truncate text-ui font-medium">{artifact.name}</span>
          <span className="mt-1 flex min-w-0 items-center gap-2 text-meta text-ink-3">
            <span className="truncate">{source(artifact)}</span>
            <span className="ml-auto shrink-0">{formatBytes(artifact.size)}</span>
          </span>
        </span>
        {!gallery && (
          <time
            dateTime={artifact.createdAt}
            className="shrink-0 text-meta text-ink-3 mobile:hidden"
          >
            {formatDateTime(artifact.createdAt)}
          </time>
        )}
      </button>
    </li>
  );
}

function CatalogError({ message, retry }: { message: string; retry: () => void }) {
  return (
    <div className="flex items-center gap-3 py-3 text-secondary">
      <p role="alert">{message}</p>
      <Button icon="refresh" touchTarget onClick={retry}>
        Retry
      </Button>
    </div>
  );
}

/**
 * Browses files from the user's current organization and readable personal sessions.
 * @param props - Optional scope and linked artifact version.
 * @returns The signed-in catalog page.
 */
export function CatalogPage({
  initialProject,
  initialSession,
  linkedArtifactId,
}: {
  initialProject?: ProjectScope;
  initialSession?: string;
  linkedArtifactId?: string;
}) {
  const [project, setProject] = useState(initialProject ?? '');
  const [session, setSession] = useState(initialSession ?? '');
  const [type, setType] = useState('');
  const [name, setName] = useState('');
  const [searchName, setSearchName] = useState('');
  useEffect(() => {
    const timer = setTimeout(() => {
      setSearchName(name.trim());
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [name]);
  const [gallery, setGallery] = useState(true);
  const [selected, setSelected] = useState<string>();
  const navigate = useNavigate();
  const closePreview = () => {
    setSelected(undefined);
    if (linkedArtifactId !== undefined) {
      void navigate({
        to: '/artifact-catalog',
        search: (previous) => ({ ...previous, artifactId: undefined }),
        replace: true,
      });
    }
  };
  const organizationId = useCurrentOrganization()?.id;
  const canDownloadProject =
    useOrganizationAccess(undefined)('session.artifacts.download') === null;
  const projects = useProjects();
  const sessionParams = project === '' ? '' : `&projectId=${encodeURIComponent(project)}`;
  const sessions = useQuery({
    queryKey: ['artifact-session-choices', organizationId, project],
    queryFn: async ({ signal }) =>
      (
        await Promise.all(
          [false, true].map((archived) =>
            apiJson(
              'GET',
              `/api/sessions?archived=${String(archived)}${sessionParams}`,
              SessionSummarySchema.array(),
              undefined,
              signal,
            ),
          ),
        )
      ).flat(),
  });
  const params = new URLSearchParams();
  if (project) params.set('projectId', project);
  if (session) params.set('sessionId', session);
  if (type) params.set('mediaType', type);
  const scopeKey = params.toString();
  if (searchName) params.set('name', searchName);
  const query = useInfiniteQuery({
    queryKey: ['artifact-catalog', organizationId, scopeKey, searchName],
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }) => {
      const search = new URLSearchParams(params);
      if (pageParam !== null) search.set('before', pageParam);
      return apiJson(
        'GET',
        `${ARTIFACT_CATALOG_PATH}?${search}`,
        ArtifactCatalogPageSchema,
        undefined,
        signal,
      );
    },
    getNextPageParam: (page) => page.nextCursor,
    placeholderData: (previous, previousQuery) =>
      previousQuery?.queryKey[1] === organizationId && previousQuery?.queryKey[2] === scopeKey
        ? previous
        : undefined,
  });
  const loadError = query.isError && !query.isFetchNextPageError;
  const artifacts = loadError ? [] : (query.data?.pages.flatMap((page) => page.artifacts) ?? []);
  const catalogPreview = artifacts.find(({ id }) => id === (linkedArtifactId ?? selected));
  const linked = useQuery({
    queryKey: ['artifact-preview', linkedArtifactId],
    enabled: linkedArtifactId !== undefined && catalogPreview === undefined,
    queryFn: ({ signal }) =>
      apiJson('GET', `/api/artifacts/${linkedArtifactId}`, ArtifactSchema, undefined, signal),
    retry: false,
  });
  const preview = catalogPreview ?? (linkedArtifactId === undefined ? undefined : linked.data);
  const sessionOptions = new Map(
    artifacts.map((artifact) => [artifact.sessionId, artifact.sessionName]),
  );
  for (const summary of sessions.data ?? [])
    sessionOptions.set(summary.id, sessionDisplayTitle(summary));
  const projectOptions = [
    { value: '', label: 'All projects' },
    { value: 'none', label: 'No project' },
    ...(projects.data ?? []).map(({ id, name }) => ({ value: id, label: name })),
  ];
  const filtered = params.size > 0;
  const clear = () => {
    setProject('');
    setSession('');
    setType('');
    setName('');
    setSearchName('');
    setSelected(undefined);
  };

  return (
    <>
      <TopBar page={{ kind: 'page' }}>
        <h1 className="flex items-center gap-2 text-[18px] font-semibold">
          <Icon name="artifacts" size={16} className="text-ink-3" />
          Artifacts
        </h1>
      </TopBar>
      <ContentPanel className="overflow-y-auto">
        <div className="mx-auto flex min-h-full w-full max-w-[1320px] min-w-0 flex-col px-6 py-4 mobile:px-4">
          <div className="flex flex-wrap items-center gap-2 border-b border-line pb-3">
            <div className="flex min-w-0 items-center gap-2 mobile:w-full">
              <SearchField
                label="Search artifacts"
                placeholder="Search artifacts"
                value={name}
                maxLength={MAX_ARTIFACT_NAME_LENGTH}
                onChange={(event) => {
                  setName(event.target.value);
                  setSelected(undefined);
                }}
                className="w-52 max-w-full mobile:min-h-10 mobile:min-w-0 mobile:flex-1"
              />
              <div className="flex shrink-0 gap-1" role="group" aria-label="Artifact layout">
                <Button
                  icon="board"
                  aria-label="Gallery view"
                  aria-pressed={gallery}
                  onClick={() => {
                    setGallery(true);
                  }}
                  touchTarget
                  className={gallery ? 'bg-surface-3' : ''}
                />
                <Button
                  icon="list"
                  aria-label="List view"
                  aria-pressed={!gallery}
                  onClick={() => {
                    setGallery(false);
                  }}
                  touchTarget
                  className={gallery ? '' : 'bg-surface-3'}
                />
              </div>
            </div>
            <div className="ml-auto flex min-w-0 flex-wrap gap-2 mobile:ml-0">
              <ChoiceMenu
                label="Project"
                value={project}
                items={projectOptions}
                onSelect={(value) => {
                  setProject(value);
                  setSession('');
                  setSelected(undefined);
                }}
              />
              <ChoiceMenu
                label="Session"
                value={session}
                items={[
                  { value: '', label: 'All sessions' },
                  ...Array.from(sessionOptions, ([value, label]) => ({ value, label })).sort(
                    (a, b) => a.label.localeCompare(b.label),
                  ),
                ]}
                onSelect={(value) => {
                  setSession(value);
                  setSelected(undefined);
                }}
              />
              <ChoiceMenu
                label="Type"
                value={type}
                items={formats}
                onSelect={(value) => {
                  setType(value);
                  setSelected(undefined);
                }}
              />
              {(filtered || name.trim() !== '') && (
                <Button onClick={clear} touchTarget>
                  Clear filters
                </Button>
              )}
            </div>
          </div>
          {projects.isError && (
            <CatalogError
              message={`Couldn’t load projects. ${errorMessage(projects.error)}`}
              retry={() => void projects.refetch()}
            />
          )}
          {sessions.isError && (
            <CatalogError
              message={`Couldn’t load session filters. ${errorMessage(sessions.error)}`}
              retry={() => void sessions.refetch()}
            />
          )}
          {query.isPending && <Loading label="Loading artifacts" />}
          {loadError && (
            <CatalogError message={errorMessage(query.error)} retry={() => void query.refetch()} />
          )}
          {query.isSuccess && !query.isPlaceholderData && artifacts.length === 0 && (
            <div
              role="status"
              className="flex flex-1 flex-col items-center justify-center gap-2 px-4 py-16 text-center"
            >
              <Icon name="artifacts" size={18} className="text-ink-3" />
              <h2 className="text-ui font-semibold">
                {filtered ? 'No matches' : 'No artifacts yet'}
              </h2>
              {!filtered && (
                <p className="max-w-72 text-secondary text-ink-3">
                  Pages and documents your agents write show up here.
                </p>
              )}
            </div>
          )}
          {artifacts.length > 0 && (
            <ul
              aria-label="Artifacts"
              className={cx(
                'grid gap-2 py-4',
                gallery &&
                  'grid-cols-[repeat(auto-fill,minmax(min(100%,210px),1fr))] gap-3 mobile:grid-cols-2',
              )}
            >
              {artifacts.map((artifact) => (
                <ArtifactCard
                  key={artifact.id}
                  artifact={artifact}
                  gallery={gallery}
                  canDownload={artifact.projectId === null || canDownloadProject}
                  onOpen={() => {
                    setSelected(artifact.id);
                  }}
                />
              ))}
            </ul>
          )}
          {query.isFetchNextPageError && (
            <CatalogError
              message={errorMessage(query.error)}
              retry={() => void query.fetchNextPage()}
            />
          )}
          {query.hasNextPage && !query.isError && (
            <Button
              className="self-center"
              disabled={query.isFetching}
              touchTarget
              onClick={() => void query.fetchNextPage()}
            >
              {query.isFetchingNextPage ? 'Loading artifacts…' : 'Load more'}
            </Button>
          )}
        </div>
      </ContentPanel>
      {preview !== undefined && (
        <ArtifactPreview
          key={preview.id}
          artifact={preview}
          canDownload={preview.projectId === null || canDownloadProject}
          source={catalogPreview && source(catalogPreview)}
          onClose={closePreview}
        />
      )}
      {linkedArtifactId !== undefined && preview === undefined && (
        <Modal open onClose={closePreview} title="Artifact preview" className="max-w-[520px]">
          {linked.isError ? (
            <CatalogError
              message={errorMessage(linked.error)}
              retry={() => void linked.refetch()}
            />
          ) : (
            <Loading label="Loading artifact" />
          )}
        </Modal>
      )}
    </>
  );
}
