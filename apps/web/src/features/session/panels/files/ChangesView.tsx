import type { WorkspaceChanges, WorkspaceReviewScope, WorkspaceSnapshot } from '@app/protocol';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { Icon } from '../../../../ui/Icon';
import { Button } from '../../../../ui/Button';
import { HighlightedCode } from '../../code/HighlightedCode';
import { fileLanguage } from '../../code/languages';
import {
  fetchReviewChanges,
  fetchReviewCommits,
  fetchReviewPatch,
  fetchReviewRepositories,
  saveReviewViewed,
} from './api';
import { PanelMessage } from './PanelMessage';
import { retryWorkspaceRequest, workspaceKeys } from './queries';

type Change = WorkspaceChanges['files'][number];
type ReviewProps = { sessionId: string; readable: boolean; filter: string };
const selectClass =
  'h-8 min-w-0 max-w-full rounded-md border border-line bg-surface px-2 text-ui text-ink mobile:min-h-10';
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

type PatchRun = { start: number; marker: string; lines: string[] };

function patchRuns(patch: string): PatchRun[] {
  const runs: PatchRun[] = [];
  let inHunk = false;
  const lines = patch.replace(/\n$/, '').split('\n');
  for (const [index, line] of lines.entries()) {
    if (line.startsWith('@@ ')) inHunk = true;
    const first = line.charAt(0);
    const marker = inHunk && ['+', '-', ' '].includes(first) ? first : '';
    const previous = runs.at(-1);
    const text = marker === '' ? line : line.slice(1);
    if (previous?.marker === marker) previous.lines.push(text);
    else runs.push({ start: index, marker, lines: [text] });
  }
  return runs;
}

function UnifiedPatch({ path, patch }: { path: string; patch: string }) {
  const language = patch.length < 32_000 ? fileLanguage(path.split('/').at(-1) ?? path) : null;
  return (
    <div
      role="region"
      tabIndex={0}
      aria-label={`Unified diff for ${path}`}
      className="mono overflow-x-auto bg-panel text-[12px] leading-5"
    >
      {patchRuns(patch).map(({ start, marker, lines }) => (
        <pre
          key={start}
          className={[
            'm-0 flex min-w-max px-2',
            marker === '+'
              ? 'bg-green/10 text-green'
              : marker === '-'
                ? 'bg-red/10 text-red'
                : 'text-ink-3',
          ].join(' ')}
        >
          {marker !== '' && (
            <span className="mr-2 select-none">{lines.map(() => marker).join('\n')}</span>
          )}
          {marker === '' ? (
            <code>{lines.join('\n')}</code>
          ) : (
            <HighlightedCode text={lines.join('\n') + '\n'} language={language} />
          )}
        </pre>
      ))}
    </div>
  );
}

function ReviewScope({
  sessionId,
  repository,
  readable,
  filter,
}: ReviewProps & { repository: string }) {
  const client = useQueryClient();
  const [scope, setScope] = useState<WorkspaceReviewScope>({ scope: 'uncommitted' });
  const historical = scope.scope === 'commit' || scope.scope === 'range';
  const [shown, setShown] = useState<WorkspaceChanges>();
  const [refreshCount, setRefreshCount] = useState(0);
  const [open, setOpen] = useState<string>();
  const picker = useRef<HTMLSelectElement>(null);
  const scopeGeneration = useRef(0);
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
  const normalized = filter.trim().toLowerCase();
  const files = displayed?.files.filter(
    (file) =>
      file.path.toLowerCase().includes(normalized) ||
      file.previousPath?.toLowerCase().includes(normalized),
  );
  const progress = displayed?.files.filter((file) => file.viewed).length ?? 0;
  const chosen = scope.scope === 'commit' ? scope.commit : scope.scope;

  return (
    <>
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-line bg-surface px-2 py-1.5">
        <select
          ref={picker}
          className={selectClass}
          aria-label="Change scope"
          value={chosen}
          onChange={(event) => {
            const value = event.currentTarget.value;
            scopeGeneration.current++;
            setOpen(undefined);
            setShown(undefined);
            viewed.reset();
            setScope(
              value === 'uncommitted' || value === 'branch'
                ? { scope: value }
                : { scope: 'commit', commit: value },
            );
          }}
        >
          <option value="uncommitted">Uncommitted</option>
          <option value="branch">Branch</option>
          {chosen === scope.scope ||
          commits.data?.commits.some(({ sha }) => sha === chosen) ? null : (
            <option value={chosen}>{chosen.slice(0, 7)}</option>
          )}
          {commits.data !== undefined && commits.data.commits.length > 0 && (
            <optgroup label="Commits">
              {commits.data.commits.map(({ sha, subject }) => (
                <option key={sha} value={sha}>
                  {sha.slice(0, 7)} · {subject.slice(0, 75)}
                </option>
              ))}
            </optgroup>
          )}
        </select>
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
        <div className="min-h-0 flex-1 overflow-y-auto">
          {displayed.truncated && (
            <p className="border-b border-line px-2 py-1 text-[12px] text-ink-3">
              Showing the first {displayed.files.length} changed files
            </p>
          )}
          {files?.map((file) => {
            const opened = selected?.path === file.path;
            const [letter, label, tone] = statusLabels[file.status];
            return (
              <section key={file.path} className="border-b border-line">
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
                      <UnifiedPatch path={file.path} patch={patch.data.patch} />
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
                          <Button touchTarget variant="ghost" onClick={() => void patch.refetch()}>
                            Retry patch
                          </Button>
                        ) : (
                          'Loading patch…'
                        )}
                      </div>
                    )}
                  </>
                )}
              </section>
            );
          })}
        </div>
      )}
    </>
  );
}

/**
 * Browses changed files and records the viewer's reviewed versions by repository.
 * @param props - Session, workspace readability and file filter.
 * @returns The Changes view.
 */
export function ChangesView({ sessionId, readable, filter }: ReviewProps) {
  const [selected, setSelected] = useState<string>();
  const repositories = useQuery({
    queryKey: [...workspaceKeys.all(sessionId), 'review-repositories'],
    queryFn: () => fetchReviewRepositories(sessionId),
    enabled: readable,
    retry: retryWorkspaceRequest,
  });
  const repository = selected ?? repositories.data?.[0]?.id;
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
      {(repositories.data?.length ?? 0) > 1 && (
        <div className="border-b border-line bg-surface px-2 py-1.5">
          <select
            className={selectClass}
            aria-label="Repository"
            value={repository}
            onChange={(event) => {
              setSelected(event.currentTarget.value);
            }}
          >
            {repositories.data?.map(({ id, name }) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </select>
        </div>
      )}
      <ReviewScope
        key={repository}
        sessionId={sessionId}
        repository={repository}
        readable={readable}
        filter={filter}
      />
    </>
  );
}
