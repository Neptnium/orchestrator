import { execFile } from 'node:child_process';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { WorkspaceGitState, WorkspaceGitSummary } from '@app/protocol';

const exec = promisify(execFile);
const MAX_GIT_OUTPUT_BYTES = 4 * 1024 * 1024;
type Change = keyof WorkspaceGitSummary['changes'];
/** A Git snapshot used to mark entries and display the branch summary. */
export interface GitMarks {
  /** Branch and status counts from the Git snapshot. */
  summary: WorkspaceGitSummary;
  /**
   * Returns the Git mark for an entry.
   *
   * @param path - Workspace-relative path.
   * @param directory - Whether the entry is a directory.
   * @returns The mark, or null outside a repository.
   */
  state(path: string, directory: boolean): WorkspaceGitState | null;
}

/**
 * Runs a bounded, local Git command against an explicitly selected checkout.
 * @param cwd - Open workspace directory.
 * @param signal - Request deadline.
 * @param args - Git arguments.
 * @param gitDir - Verified metadata directory for a linked checkout.
 * @param maxBuffer - Optional limit for a smaller response.
 * @returns Git stdout.
 */
export async function workspaceGit(
  cwd: string,
  signal: AbortSignal,
  args: string[],
  gitDir = '.git',
  maxBuffer = MAX_GIT_OUTPUT_BYTES,
): Promise<string> {
  const { stdout } = await exec(
    'git',
    [
      `--git-dir=${gitDir}`,
      '--work-tree=.',
      '--no-optional-locks',
      '--literal-pathspecs',
      '-c',
      'core.fsmonitor=false',
      '-c',
      'core.untrackedCache=false',
      ...args,
    ],
    {
      cwd,
      signal,
      killSignal: 'SIGKILL',
      maxBuffer,
      env: {
        PATH: process.env.PATH,
        LC_ALL: 'C',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_TERMINAL_PROMPT: '0',
        GIT_NO_LAZY_FETCH: '1',
        GIT_ALLOW_PROTOCOL: '',
      },
    },
  );
  return stdout;
}

function missingEntry(error: unknown): undefined {
  if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
  throw error;
}

function hasDescendant(sortedPaths: string[], path: string): boolean {
  const prefix = path + '/';
  let low = 0;
  let high = sortedPaths.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if ((sortedPaths[mid] ?? '') < prefix) low = mid + 1;
    else high = mid;
  }
  return sortedPaths[low]?.startsWith(prefix) ?? false;
}

function changeOf(xy: string): Change {
  if (xy.includes('D')) return 'deleted';
  if (xy.includes('A')) return 'new';
  return 'modified';
}

/**
 * Reads porcelain status and, for listings, the index paths used to mark directories.
 *
 * @param cwd - Open workspace directory.
 * @param signal - Shared request deadline, including Git subprocesses.
 * @param includeIgnored - Whether to collect ignored entry marks.
 * @param listingPath - Directory being listed, or undefined when directory marks are unnecessary.
 * @returns Git summary and an entry status lookup.
 * @throws If Git fails or exceeds the request budget.
 */
export async function inspectGit(
  cwd: string,
  signal: AbortSignal,
  includeIgnored: boolean,
  listingPath?: string,
): Promise<GitMarks> {
  const summary: WorkspaceGitSummary = {
    isRepository: false,
    branch: null,
    headCommit: null,
    upstream: null,
    ahead: null,
    behind: null,
    changes: { modified: 0, new: 0, deleted: 0, conflicted: 0 },
    changedFiles: 0,
  };

  // The runner clones ordinary repositories. Avoid Git discovery outside
  // the workspace and metadata redirects through .git files or symlinks.
  const metadata = await lstat(join(cwd, '.git')).catch(missingEntry);
  if (!metadata?.isDirectory()) return { summary, state: () => null };
  if (await lstat(join(cwd, '.git', 'commondir')).catch(missingEntry)) {
    return { summary, state: () => null };
  }
  signal.throwIfAborted();

  const [status, index] = await Promise.all([
    workspaceGit(cwd, signal, [
      'status',
      '--porcelain=v2',
      '-z',
      '--branch',
      '--ahead-behind',
      '--renames',
      '--ignore-submodules=all',
      '--untracked-files=all',
      ...(includeIgnored ? ['--ignored=matching'] : []),
    ]),
    listingPath === undefined
      ? ''
      : workspaceGit(cwd, signal, [
          'ls-files',
          '-z',
          '--cached',
          '--',
          ...(listingPath ? [listingPath] : []),
        ]),
  ]);

  summary.isRepository = true;
  const changed = new Map<string, Change>();
  const ignored = new Set<string>();
  const records = status.split('\0');
  for (let i = 0; i < records.length; i++) {
    const record = records[i] ?? '';
    if (record.startsWith('# branch.')) {
      const match = /^# branch\.(\w+) (.*)$/.exec(record);
      if (!match) continue;
      const value = match[2] ?? '';
      switch (match[1]) {
        case 'head':
          summary.branch = value === '(detached)' ? null : value;
          break;
        case 'oid':
          summary.headCommit = value === '(initial)' ? null : value;
          break;
        case 'upstream':
          summary.upstream = value;
          break;
        case 'ab': {
          const counts = /^\+(\d+) -(\d+)$/.exec(value);
          if (counts) {
            summary.ahead = Number(counts[1]);
            summary.behind = Number(counts[2]);
          }
          break;
        }
      }
      continue;
    }
    if (record.startsWith('! ')) {
      ignored.add(record.slice(2).replace(/\/$/, ''));
      continue;
    }
    const kind = record[0];
    const fields = kind === '1' ? 8 : kind === '2' ? 9 : kind === 'u' ? 10 : 1;
    if (kind !== '1' && kind !== '2' && kind !== 'u' && kind !== '?') continue;
    let offset = 0;
    for (let field = 0; field < fields; field++) offset = record.indexOf(' ', offset) + 1;
    const path = record.slice(offset);
    const category =
      kind === '?' ? 'new' : kind === 'u' ? 'conflicted' : changeOf(record.slice(2, 4));
    changed.set(path, category);
    summary.changes[category]++;
    summary.changedFiles++;
    // A rename counts once, but both the source and destination directories changed.
    if (kind === '2') {
      const source = records[++i];
      if (source !== undefined && record.startsWith('R', record.lastIndexOf(' ', offset - 2) + 1)) {
        changed.set(source, 'deleted');
      }
    }
  }

  const changedPaths = [...changed.keys()].sort();
  const indexedPaths = new Set(index.split('\0'));
  const trackedPaths = [
    ...indexedPaths,
    ...changedPaths.filter((path) => changed.get(path) !== 'new'),
  ].sort();

  return {
    summary,
    state(path, directory) {
      for (
        let candidate = path;
        candidate !== '';
        candidate = candidate.slice(0, Math.max(0, candidate.lastIndexOf('/')))
      ) {
        if (ignored.has(candidate)) return 'ignored';
        // Git reports an untracked nested repository as a single directory record.
        if (changed.get(candidate + '/') === 'new') return 'new';
      }
      const change = changed.get(path);
      if (directory) {
        // A submodule is tracked at the directory path itself.
        const tracked =
          indexedPaths.has(path) ||
          (change !== undefined && change !== 'new') ||
          hasDescendant(trackedPaths, path);
        if (!tracked) return 'new';
        return change !== undefined || hasDescendant(changedPaths, path) ? 'modified' : 'clean';
      }
      return change === 'deleted' ? 'modified' : (change ?? 'clean');
    },
  };
}
