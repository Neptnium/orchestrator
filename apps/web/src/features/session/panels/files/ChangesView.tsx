import type {
  ReviewThread,
  ReviewThreads,
  WorkspaceChanges,
  WorkspacePath,
  WorkspaceReviewScope,
  WorkspaceSnapshot,
} from '@app/protocol';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { DropdownTrigger } from '../../../../ui/DropdownTrigger';
import { Icon } from '../../../../ui/Icon';
import { Menu, type MenuItem } from '../../../../ui/Menu';
import { Button } from '../../../../ui/Button';
import { useShellLayout } from '../../../../shell/layout';
import { IconButton } from '../../../../ui/IconButton';
import { useDocumentNavigation } from '../../documents/open-documents';
import { meQuery } from '../../../auth/queries';
import {
  fetchReviewChanges,
  fetchReviewCommits,
  fetchReviewPatch,
  fetchReviewRepositories,
  fetchReviewThreads,
  saveReviewViewed,
} from './api';
import { DiffReviewPatch } from './DiffReviewPatch';
import { useFilesView, type FilesViewState } from './files-view';
import { reviewComparisonKey } from './diff-lines';
import { OutdatedReviewThreads, type ReviewSendTarget } from './ReviewThreadCard';
import { SendReviewThreadDialog } from './SendReviewThreadDialog';
import { PanelMessage } from './PanelMessage';
import { retryWorkspaceRequest, workspaceKeys } from './queries';

type Change = WorkspaceChanges['files'][number];
/**
 * A diff document's own target (`documents/`): the file to open, or null for
 * every change. Absent in the Files panel, which follows the sidebar's
 * "Open in review diff" target instead.
 */
type DocumentTarget = { path: WorkspacePath } | null;
type ReviewProps = {
  sessionId: string;
  readable: boolean;
  filter: string;
  /** See {@link DocumentTarget}; memoized by the caller. */
  target?: DocumentTarget;
};
const statusLabels = {
  added: ['A', 'Added', 'text-green'],
  modified: ['M', 'Modified', 'text-orange'],
  deleted: ['D', 'Deleted', 'text-red'],
  renamed: ['R', 'Renamed', 'text-blue'],
  copied: ['C', 'Copied', 'text-blue'],
  type_changed: ['T', 'Type changed', 'text-orange'],
} as const;

function sameSnapshot(a: WorkspaceSnapshot, b: WorkspaceSnapshot, historical: boolean): boolean {
  return a.head === b.head && (historical || a.workingTree === b.workingTree);
}

function sameChanges(a: WorkspaceChanges, b: WorkspaceChanges, historical: boolean): boolean {
  return (
    sameSnapshot(a.snapshot, b.snapshot, historical) &&
    a.truncated === b.truncated &&
    a.files.length === b.files.length &&
    a.files.every((file, i) => file.identity === b.files[i]?.identity)
  );
}

function ReviewScope({
  sessionId,
  repository,
  readable,
  filter,
  target,
  panel,
  viewerId,
  onChanged,
}: ReviewProps & {
  repository: string;
  panel: ReviewThreads | undefined;
  viewerId: string | undefined;
  onChanged: () => void;
}) {
  const client = useQueryClient();
  const [{ reviewTarget: sidebarTarget }] = useFilesView(sessionId);
  // A document follows its own target only, never the sidebar's.
  const reviewTarget: FilesViewState['reviewTarget'] =
    target === undefined ? sidebarTarget : target;
  const [scope, setScope] = useState<WorkspaceReviewScope>(
    reviewTarget?.scope ?? { scope: 'uncommitted' },
  );
  const [sendTarget, setSendTarget] = useState<ReviewSendTarget>();
  const historical = scope.scope === 'commit' || scope.scope === 'range';
  const [shown, setShown] = useState<WorkspaceChanges>();
  const [refreshCount, setRefreshCount] = useState(0);
  const documents = useDocumentNavigation(sessionId);
  const { panelInline, setSheetOpen } = useShellLayout();
  const [open, setOpen] = useState<string | undefined>(reviewTarget?.path);
  // "Open in review diff" from a file document opens its diff, again each time.
  const [seenTarget, setSeenTarget] = useState(reviewTarget);
  if (reviewTarget !== seenTarget) {
    setSeenTarget(reviewTarget);
    if (reviewTarget !== null) setOpen(reviewTarget.path);
    // A target with its own comparison (a pull request's files) switches to it.
    if (reviewTarget?.scope !== undefined) {
      setShown(undefined);
      setScope(reviewTarget.scope);
    }
  }
  const listRef = useRef<HTMLDivElement>(null);
  const picker = useRef<HTMLButtonElement | null>(null);
  const scopeGeneration = useRef(0);
  // A comparison switched by a target makes a refresh still in flight stale.
  useEffect(() => {
    if (reviewTarget?.scope !== undefined) scopeGeneration.current++;
  }, [reviewTarget]);

  const reviewKey = [...workspaceKeys.all(sessionId), 'review', repository];
  const listKey = [...reviewKey, 'changes', scope];
  const commits = useQuery({
    queryKey: [...reviewKey, 'commits'],
    queryFn: () => fetchReviewCommits(sessionId, repository),
    enabled: readable,
    retry: retryWorkspaceRequest,
  });
  const latest = useQuery({
    queryKey: listKey,
    queryFn: () => fetchReviewChanges(sessionId, repository, scope),
    enabled: readable,
    refetchInterval: 15_000,
    retry: retryWorkspaceRequest,
  });
  if (shown === undefined && latest.data !== undefined) setShown(latest.data);
  const selected = open === undefined ? undefined : shown?.files.find((file) => file.path === open);
  const patch = useQuery({
    queryKey: [
      'workspace-review-patch',
      sessionId,
      repository,
      scope,
      shown?.snapshot,
      selected?.path,
      selected?.identity,
      refreshCount,
    ],
    queryFn: () => fetchReviewPatch(sessionId, repository, scope, selected?.path ?? ''),
    enabled: readable && selected !== undefined,
    staleTime: Infinity,
    retry: retryWorkspaceRequest,
  });
  const patchMatches =
    patch.data !== undefined &&
    shown !== undefined &&
    sameSnapshot(shown.snapshot, patch.data.snapshot, historical) &&
    selected?.identity === patch.data.identity;
  const stale =
    shown !== undefined &&
    ((latest.data !== undefined && !sameChanges(shown, latest.data, historical)) ||
      (patch.data !== undefined && !patchMatches));

  const viewed = useMutation({
    mutationFn: ({ file, next }: { file: Change; next: boolean }) =>
      saveReviewViewed(sessionId, repository, file.path, next ? file.identity : null),
    onSuccess: ({ viewed: isViewed }, { file }) => {
      const update = (current: WorkspaceChanges | undefined) =>
        current === undefined
          ? current
          : {
              ...current,
              files: current.files.map((item) =>
                item.path === file.path && item.identity === file.identity
                  ? { ...item, viewed: isViewed }
                  : item,
              ),
            };
      setShown(update);
      client.setQueryData<WorkspaceChanges>(listKey, update);
      void client.invalidateQueries({ queryKey: [...reviewKey, 'changes'] });
    },
  });
  const displayed =
    latest.data !== undefined && shown !== undefined && !stale ? latest.data : shown;
  // Brings the target's row into view once it is drawn (a cold deep link
  // draws it when the changes load), once per target.
  const scrolledFor = useRef<FilesViewState['reviewTarget']>(null);
  useEffect(() => {
    if (reviewTarget === null || scrolledFor.current === reviewTarget) return;
    const sections = listRef.current?.querySelectorAll<HTMLElement>('[data-diff-path]') ?? [];
    for (const section of sections) {
      if (section.dataset['diffPath'] !== reviewTarget.path) continue;
      section.scrollIntoView({ block: 'start' });
      scrolledFor.current = reviewTarget;
    }
  }, [reviewTarget, open, displayed]);
  const normalized = filter.trim().toLowerCase();
  const files = displayed?.files.filter(
    (file) =>
      file.path.toLowerCase().includes(normalized) ||
      file.previousPath?.toLowerCase().includes(normalized),
  );
  const progress = displayed?.files.filter((file) => file.viewed).length ?? 0;
  const chosen = reviewComparisonKey(scope);
  const reviewByPath = new Map<string, ReviewThread[]>();
  const revisions = new Map<string, { comparison: WorkspaceReviewScope; label: string }>();
  for (const { sha, subject } of commits.data?.commits ?? []) {
    revisions.set(sha, {
      comparison: { scope: 'commit', commit: sha },
      label: `${sha.slice(0, 7)} · ${subject.slice(0, 75)}`,
    });
  }
  for (const thread of panel?.threads ?? []) {
    if (thread.anchor.repository !== repository) continue;
    const { comparison, path } = thread.anchor;
    const key = reviewComparisonKey(comparison);
    if (!revisions.has(key) && (comparison.scope === 'commit' || comparison.scope === 'range')) {
      const label =
        comparison.scope === 'commit'
          ? key.slice(0, 7)
          : `${comparison.from.slice(0, 7)}…${comparison.to.slice(0, 7)}`;
      revisions.set(key, { comparison, label });
    }
    if (key !== chosen) continue;
    const current = reviewByPath.get(path);
    if (current === undefined) reviewByPath.set(path, [thread]);
    else current.push(thread);
  }
  const inDiff = new Set(displayed?.files.map(({ path }) => path));
  const detached =
    latest.isPending && displayed === undefined
      ? []
      : [...reviewByPath.entries()].flatMap(([path, threads]) => (inDiff.has(path) ? [] : threads));
  const controls = {
    sessionId,
    viewerId,
    canModerate: panel?.canModerate ?? false,
    canSend: panel?.canSend ?? false,
    onChanged,
    onSend: setSendTarget,
  };

  // The scope menu: the two workspace comparisons, then each known commit or range.
  const scopeItems: MenuItem<string>[] = [
    { value: 'uncommitted', label: 'Uncommitted' },
    { value: 'branch', label: 'Branch' },
    ...(chosen !== scope.scope && !revisions.has(chosen)
      ? [{ value: chosen, label: chosen.slice(0, 7), description: 'Commit' }]
      : []),
    ...[...revisions].map(([value, { label }]) => ({ value, label, description: 'Commit' })),
  ];
  const scopeLabel = scopeItems.find(({ value }) => value === chosen)?.label ?? chosen.slice(0, 7);
  return (
    <>
      {sendTarget !== undefined && (
        <SendReviewThreadDialog
          sessionId={sessionId}
          target={sendTarget}
          repositoryName={
            panel?.repositories.find(({ id }) => id === repository)?.name ?? repository
          }
          onClose={() => {
            setSendTarget(undefined);
          }}
          onSent={() => {
            setSendTarget(undefined);
            onChanged();
          }}
        />
      )}
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-line bg-surface px-2 py-1.5">
        <Menu<string>
          label="Change scope"
          items={scopeItems}
          value={chosen}
          className="min-w-[220px]"
          onSelect={(value) => {
            scopeGeneration.current++;
            setOpen(undefined);
            setShown(undefined);
            viewed.reset();
            setScope(
              value === 'uncommitted' || value === 'branch'
                ? { scope: value }
                : (revisions.get(value)?.comparison ?? scope),
            );
          }}
          renderTrigger={({ ref, ...props }) => (
            <DropdownTrigger
              {...props}
              ref={(node) => {
                ref.current = node;
                picker.current = node;
              }}
              aria-label={`Change scope: ${scopeLabel}`}
              className="h-8 min-w-0 max-w-full mobile:h-10"
            >
              <span className="clip">{scopeLabel}</span>
            </DropdownTrigger>
          )}
        />
        {displayed !== undefined && (
          <span className="ml-auto text-[12px] text-ink-3" role="status">
            {progress} of {displayed.files.length} viewed
          </span>
        )}
      </div>
      {(commits.isError || commits.data?.truncated) && (
        <div className="flex items-center justify-between gap-2 border-b border-line px-2 text-[12px] text-ink-3">
          {commits.isError ? 'Commit history unavailable' : 'Showing the most recent commits'}
          {commits.isError && (
            <Button touchTarget variant="ghost" onClick={() => void commits.refetch()}>
              Retry
            </Button>
          )}
        </div>
      )}
      {(stale || (latest.isError && shown !== undefined)) && (
        <div className="flex items-center justify-between gap-2 border-b border-line bg-surface px-2 text-[12px] text-ink">
          <span role="status">
            {stale ? 'Workspace changed' : 'Could not check for workspace changes'}
          </span>
          <Button
            touchTarget
            variant="ghost"
            disabled={latest.isFetching || viewed.isPending}
            onClick={() => {
              const generation = scopeGeneration.current;
              void latest.refetch().then(({ data, isSuccess }) => {
                if (isSuccess && scopeGeneration.current === generation) {
                  picker.current?.focus();
                  setOpen(undefined);
                  setShown(data);
                  setRefreshCount((count) => count + 1);
                }
              });
            }}
          >
            Refresh
          </Button>
        </div>
      )}
      {viewed.isError && (
        <p role="alert" className="border-b border-line px-2 py-1 text-[12px] text-red">
          Could not save viewed state. Try again.
        </p>
      )}
      <div ref={listRef} className="flex min-h-0 flex-1 flex-col overflow-y-auto">
        {displayed === undefined ? (
          latest.isError ? (
            <PanelMessage
              alert
              title="Could not load changes"
              onRetry={() => void latest.refetch()}
            />
          ) : (
            <PanelMessage busy title="Loading changes…" />
          )
        ) : files?.length === 0 ? (
          <PanelMessage
            icon="file"
            title={normalized === '' ? 'No changes in this scope' : 'No matching changes'}
          />
        ) : (
          <>
            {displayed.truncated && (
              <p className="border-b border-line px-2 py-1 text-[12px] text-ink-3">
                Showing the first {displayed.files.length} changed files
              </p>
            )}
            {files?.map((file) => {
              const opened = selected?.path === file.path;
              const threads = reviewByPath.get(file.path) ?? [];
              const [letter, label, tone] = statusLabels[file.status];
              return (
                <section
                  key={file.path}
                  data-diff-path={file.path}
                  className="border-b border-line"
                >
                  <div className="flex min-h-10 min-w-0 items-center gap-2 bg-surface px-2">
                    <button
                      type="button"
                      className="hov flex min-h-9 min-w-0 flex-1 items-center gap-2 text-left mobile:min-h-10"
                      aria-expanded={opened}
                      aria-label={`Diff for ${file.path}`}
                      disabled={stale && !opened}
                      onClick={() => {
                        setOpen(opened ? undefined : file.path);
                      }}
                    >
                      <Icon
                        name={opened ? 'chevron-down' : 'chevron-right'}
                        size={14}
                        className="shrink-0 text-ink-3"
                      />
                      <span
                        title={label}
                        aria-label={label}
                        className={`mono shrink-0 text-[12px] ${tone}`}
                      >
                        {letter}
                      </span>
                      <span className="mono min-w-0 truncate text-[12px]" title={file.path}>
                        {file.path}
                      </span>
                    </button>
                    {file.additions !== null && (
                      <span className="num text-[12px] text-green">+{file.additions}</span>
                    )}
                    {file.deletions !== null && (
                      <span className="num text-[12px] text-red">−{file.deletions}</span>
                    )}
                    {file.status !== 'deleted' && (
                      <IconButton
                        icon="file"
                        size={24}
                        iconSize={12}
                        label={`Open ${file.path}`}
                        onClick={() => {
                          documents.open({ kind: 'file', path: file.path });
                          if (!panelInline) setSheetOpen(false);
                        }}
                        className="shrink-0 mobile:size-10"
                      />
                    )}
                    {threads.length > 0 && (
                      <span
                        className="flex shrink-0 items-center gap-1 text-[12px] text-ink-3"
                        aria-label={`${threads.length} review ${threads.length === 1 ? 'thread' : 'threads'}`}
                      >
                        <Icon name="message" size={12} />
                        {threads.length}
                      </span>
                    )}
                    <label className="flex h-9 w-8 shrink-0 items-center justify-center mobile:h-10 mobile:w-10">
                      <input
                        type="checkbox"
                        className="size-4"
                        aria-label={`Viewed ${file.path}`}
                        checked={file.viewed}
                        disabled={stale || viewed.isPending}
                        onChange={(event) => {
                          viewed.mutate({ file, next: event.currentTarget.checked });
                        }}
                      />
                    </label>
                  </div>
                  {opened && (
                    <>
                      {file.previousPath !== null && (
                        <p className="mono break-all px-2 py-1 text-[12px] text-ink-3">
                          From {file.previousPath}
                        </p>
                      )}
                      {patchMatches && patch.data.kind === 'text' && patch.data.patch !== null ? (
                        <DiffReviewPatch
                          key={file.identity}
                          patch={patch.data.patch}
                          threads={threads}
                          version={{
                            repository,
                            path: file.path,
                            comparison: scope,
                            identity: file.identity,
                          }}
                          controls={controls}
                          stale={stale}
                        />
                      ) : (
                        <div className="px-2 py-2 text-[12px] text-ink-3" role="status">
                          {patchMatches ? (
                            patch.data.kind === 'binary' ? (
                              'Binary file'
                            ) : (
                              'Patch is too large to display'
                            )
                          ) : stale ? (
                            'Refresh to load this patch'
                          ) : patch.isError ? (
                            <Button
                              touchTarget
                              variant="ghost"
                              onClick={() => void patch.refetch()}
                            >
                              Retry patch
                            </Button>
                          ) : (
                            'Loading patch…'
                          )}
                        </div>
                      )}
                      {((patchMatches && patch.data.kind !== 'text') || patch.isError) && (
                        <OutdatedReviewThreads threads={threads} controls={controls} />
                      )}
                    </>
                  )}
                </section>
              );
            })}
          </>
        )}
        <OutdatedReviewThreads
          threads={detached}
          controls={controls}
          title={displayed === undefined ? 'Review threads' : 'Outdated'}
        />
      </div>
    </>
  );
}

/**
 * The checkout a workspace path belongs to, by its folder prefix (the longest
 * one), and the path relative to it.
 *
 * @param choices - The review repositories, when loaded.
 * @param path - A workspace path, as a files card lists it.
 * @returns The repository and relative path, or undefined when no checkout folder prefixes it.
 */
function checkoutOf(
  choices: readonly { id: string; folder: string }[] | undefined,
  path: WorkspacePath,
): { repository: string; path: WorkspacePath } | undefined {
  const match = (choices ?? [])
    .filter(({ folder }) => folder !== '' && path.startsWith(`${folder}/`))
    .sort((a, b) => b.folder.length - a.folder.length)[0];
  return match === undefined
    ? undefined
    : { repository: match.id, path: path.slice(match.folder.length + 1) };
}

/**
 * Browses changed files and records the viewer's reviewed versions by repository.
 * @param props - Session, workspace readability and file filter.
 * @returns The Changes view.
 */
export function ChangesView({ sessionId, readable, filter, target }: ReviewProps) {
  const [selected, setSelected] = useState<string>();
  const client = useQueryClient();
  const viewer = useQuery(meQuery());
  const threadsKey = [...workspaceKeys.all(sessionId), 'review-threads'];
  const discussion = useQuery({
    queryKey: threadsKey,
    queryFn: () => fetchReviewThreads(sessionId),
    enabled: readable,
    refetchInterval: 15_000,
  });
  const repositories = useQuery({
    queryKey: [...workspaceKeys.all(sessionId), 'review-repositories'],
    queryFn: () => fetchReviewRepositories(sessionId),
    enabled: readable,
    retry: retryWorkspaceRequest,
  });
  const choices =
    repositories.data ?? (repositories.isError ? discussion.data?.repositories : undefined);
  // A files card's path carries its checkout folder in a multi-repository
  // session: open that checkout, at the path relative to it.
  const isDocument = target !== undefined;
  const checkout = target == null ? undefined : checkoutOf(choices, target.path);
  const relative = target == null ? null : (checkout?.path ?? target.path);
  const scopedTarget = useMemo<DocumentTarget | undefined>(
    () => (!isDocument ? undefined : relative === null ? null : { path: relative }),
    [isDocument, relative],
  );
  const repository = selected ?? checkout?.repository ?? choices?.[0]?.id;
  const repositoryName = choices?.find(({ id }) => id === repository)?.name ?? repository ?? '';
  if (repository === undefined) {
    if (repositories.isError) {
      return (
        <PanelMessage
          alert
          title="Could not load repositories"
          onRetry={() => void repositories.refetch()}
        />
      );
    }
    return repositories.data === undefined ? (
      <PanelMessage busy title="Loading repositories…" />
    ) : (
      <PanelMessage title="No repositories" />
    );
  }
  return (
    <>
      {(choices?.length ?? 0) > 1 && (
        <div className="border-b border-line bg-surface px-2 py-1.5">
          <Menu<string>
            label="Repository"
            items={choices?.map(({ id, name }) => ({ value: id, label: name })) ?? []}
            value={repository}
            className="min-w-[220px]"
            onSelect={setSelected}
            renderTrigger={(props) => (
              <DropdownTrigger
                {...props}
                aria-label={`Repository: ${repositoryName}`}
                className="h-8 min-w-0 max-w-full mobile:h-10"
              >
                <span className="clip">{repositoryName}</span>
              </DropdownTrigger>
            )}
          />
        </div>
      )}
      {discussion.isError && (
        <div className="flex shrink-0 items-center justify-between border-b border-line px-2 text-secondary text-ink-3">
          <span role="alert">Could not load review threads</span>
          <Button touchTarget onClick={() => void discussion.refetch()}>
            Retry
          </Button>
        </div>
      )}
      <ReviewScope
        key={repository}
        sessionId={sessionId}
        repository={repository}
        readable={readable}
        filter={filter}
        {...(scopedTarget === undefined ? {} : { target: scopedTarget })}
        panel={discussion.data}
        viewerId={viewer.data?.id}
        onChanged={() => {
          void client.invalidateQueries({ queryKey: threadsKey });
        }}
      />
    </>
  );
}
