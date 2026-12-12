import { execFile } from 'node:child_process';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { ChangedFileSchema, MAX_CHANGED_FILES, type EventPayload } from '@app/protocol';
import { withoutSecrets } from '../secrets.js';

const gitFile = promisify(execFile);
const DEADLINE_MS = 2000;
const MAX_DIFF_BYTES = 8 * 1024 * 1024;

function git(workdir: string, signal: AbortSignal, index?: string) {
  const env = withoutSecrets(process.env);
  if (index !== undefined) env.GIT_INDEX_FILE = index;
  return async (...args: string[]): Promise<string> => {
    const { stdout } = await gitFile('git', args, {
      cwd: workdir,
      env,
      signal,
      killSignal: 'SIGKILL',
      maxBuffer: MAX_DIFF_BYTES,
      // Preserve bytes so an invalid UTF-8 file name is omitted, without losing its totals.
      encoding: 'latin1',
    });
    return stdout;
  };
}

/**
 * Captures tracked and unignored workspace files as a Git tree through a private index.
 * @param workdir - Workspace repository root.
 * @param shutdown - Cancels the operation when the session is shutting down.
 * @param deadlineMs - Maximum time for the Git commands, in milliseconds.
 * @returns The tree id, or null when unavailable within the deadline.
 */
export async function snapshotTurnFiles(
  workdir: string,
  shutdown: AbortSignal,
  deadlineMs = DEADLINE_MS,
): Promise<string | null> {
  const signal = AbortSignal.any([shutdown, AbortSignal.timeout(deadlineMs)]);
  let directory: string | undefined;
  try {
    const read = git(workdir, signal);
    const prefix = await read('rev-parse', '--show-prefix');
    if (prefix !== '\n') return null;
    const source = await read('rev-parse', '--path-format=absolute', '--git-path', 'index');
    directory = await mkdtemp(join(tmpdir(), 'turn-index-'));
    const index = join(directory, 'index');
    try {
      await copyFile(Buffer.from(source.slice(0, -1), 'latin1'), index);
    } catch (error) {
      // An unborn repository can lack an index.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const write = git(workdir, signal, index);
    await write('add', '--all', '--', '.');
    return (await write('write-tree')).trim();
  } catch {
    return null;
  } finally {
    if (directory !== undefined)
      await rm(directory, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * Diffs two workspace snapshots, keeping totals for paths outside the event list.
 * @param workdir - The same repository used to write the snapshots.
 * @param turnId - Turn that made the changes.
 * @param before - Starting tree id.
 * @param after - Final tree id.
 * @param shutdown - Cancels the operation when the session is shutting down.
 * @param deadlineMs - Maximum time for the Git commands, in milliseconds.
 * @returns The change payload, or null for an empty or unavailable diff.
 */
export async function diffTurnFiles(
  workdir: string,
  turnId: string,
  before: string,
  after: string,
  shutdown: AbortSignal,
  deadlineMs = DEADLINE_MS,
): Promise<EventPayload<'files.changed'> | null> {
  if (before === after) return null;
  const signal = AbortSignal.any([shutdown, AbortSignal.timeout(deadlineMs)]);
  const run = git(workdir, signal);
  const options = ['-z', '-M', '--no-ext-diff', '--no-textconv', before, after, '--'];
  try {
    const [names, stats] = await Promise.all([
      run('diff', '--name-status', ...options),
      run('diff', '--numstat', ...options),
    ]);
    const result: EventPayload<'files.changed'> = {
      turnId,
      files: [],
      totalFiles: 0,
      linesAdded: 0,
      linesRemoved: 0,
    };
    const fields = names.split('\0');
    const counts = stats.split('\0');
    let statIndex = 0;
    for (let index = 0; index < fields.length - 1;) {
      const status = fields[index++];
      if (status === undefined) return null;
      const rename = status.startsWith('R');
      const previous = rename ? fields[index++] : null;
      const path = fields[index++];
      const stat = counts[statIndex++];
      if (previous === undefined || path === undefined || stat === undefined) return null;
      const [addedText, removedText] = stat.split('\t', 2);
      if (rename) statIndex += 2; // NUL-delimited numstat puts both rename paths after the counts.
      const added = addedText === '-' ? null : Number(addedText);
      const removed = removedText === '-' ? null : Number(removedText);
      result.totalFiles++;
      result.linesAdded += added ?? 0;
      result.linesRemoved += removed ?? 0;
      if (result.files.length >= MAX_CHANGED_FILES) continue;
      const decodedPath = decodePath(path);
      const previousPath = previous === null ? null : decodePath(previous);
      if (decodedPath === null || (rename && previousPath === null)) continue;
      const change = rename
        ? 'renamed'
        : status === 'A'
          ? 'added'
          : status === 'D'
            ? 'deleted'
            : 'modified';
      const file = ChangedFileSchema.safeParse({
        path: decodedPath,
        previousPath,
        change,
        added,
        removed,
      });
      if (file.success) result.files.push(file.data);
    }
    return result.totalFiles === 0 ? null : result;
  } catch {
    return null;
  }
}

function decodePath(path: string): string | null {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
      Buffer.from(path, 'latin1'),
    );
  } catch {
    return null;
  }
}
