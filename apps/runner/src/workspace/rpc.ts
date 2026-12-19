import { constants, type Dirent, type Stats } from 'node:fs';
import {
  type FileHandle,
  open,
  opendir,
  lstat,
  readFile,
  readlink,
  realpath,
} from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import {
  isWorkspacePath,
  isWorkspaceSegment,
  MAX_WORKSPACE_LIST_ENTRIES,
  MAX_WORKSPACE_PATH_LENGTH,
  type WorkspaceEntry,
  type WorkspaceErrorCode,
  type WorkspaceRequest,
  type WorkspaceRpcResult,
} from '@app/protocol';
import { secrets } from '../secrets.js';
import { workspaceRoot } from '../session/workspace.js';
import { inspectGit, type GitMarks } from './git.js';
import { reviewWorkspace } from './diff.js';

const REQUEST_DEADLINE_MS = 5_000;
const GIT_MARKS_DEADLINE_MS = 2_000;
const MAX_SCANNED_ENTRIES = 10_000;
const BINARY_SAMPLE_BYTES = 8_000;
const DIRECTORY = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const LEAF = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

class WorkspaceError extends Error {
  constructor(
    readonly code: WorkspaceErrorCode,
    message: string,
  ) {
    super(message);
  }
}

function allowedSegment(name: string): boolean {
  return isWorkspaceSegment(name) && name.toLowerCase() !== '.git';
}

function descriptorPath(handle: FileHandle, path: string): string {
  // Keep each parent anchored while opening its child. A concurrent rename
  // or replacement with a symlink cannot redirect a Linux sandbox's read.
  return process.platform === 'linux' ? `/proc/${process.pid}/fd/${handle.fd.toString()}` : path;
}

async function openUnder(
  root: string,
  path: string,
  flags: number,
  signal: AbortSignal,
): Promise<FileHandle> {
  let absolute = root;
  let handle = await open(root + '/.', DIRECTORY);
  try {
    const segments = path === '' ? [] : path.split('/');
    for (const [index, segment] of segments.entries()) {
      signal.throwIfAborted();
      const child = await open(
        join(descriptorPath(handle, absolute), segment),
        index === segments.length - 1 ? flags : DIRECTORY,
      );
      await handle.close();
      handle = child;
      absolute = join(absolute, segment);
    }
    // Local runners without procfs revalidate the opened inode and its path.
    if (process.platform !== 'linux') {
      const [canonical, expected, actual] = await Promise.all([
        realpath(absolute),
        lstat(absolute),
        handle.stat(),
      ]);
      if (canonical !== absolute || expected.dev !== actual.dev || expected.ino !== actual.ino) {
        throw new WorkspaceError('outside_workspace', 'Workspace path changed while opening');
      }
    }
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

async function canonicalEntry(
  root: string,
  cwd: string,
  path: string,
  signal: AbortSignal,
): Promise<string> {
  const resolved: string[] = [];
  const pending = path.split('/');
  const outside = new WorkspaceError(
    'outside_workspace',
    'Path leads outside the readable workspace',
  );
  let links = 0;
  while (pending.length > 0) {
    signal.throwIfAborted();
    const part = pending.shift();
    if (part === undefined || part === '' || part === '.') continue;
    if (part === '..') {
      if (resolved.pop() === undefined) throw outside;
      continue;
    }
    if (!allowedSegment(part)) throw outside;

    const current = join(cwd, ...resolved, part);
    const meta = await lstat(current);
    if (!meta.isSymbolicLink()) {
      if (pending.length > 0 && !meta.isDirectory()) {
        throw new WorkspaceError('not_found', 'Workspace entry not found');
      }
      resolved.push(part);
      continue;
    }

    if (++links > 40) throw outside;
    let target = await readlink(current);
    if (isAbsolute(target)) {
      if (target !== root && !target.startsWith(root + '/')) throw outside;
      resolved.length = 0;
      target = target.slice(root.length);
    }
    pending.unshift(...target.split('/'));
  }
  return resolved.join('/');
}

async function openReviewEntry(
  cwd: string,
  path: string,
  signal: AbortSignal,
): Promise<FileHandle | Buffer | null> {
  const parentPath = dirname(path);
  const parent = await openUnder(cwd, parentPath === '.' ? '' : parentPath, DIRECTORY, signal);
  try {
    const directory = descriptorPath(parent, join(cwd, parentPath));
    const file = join(directory, basename(path));
    const type = await lstat(file);
    if (!type.isFile() && !type.isSymbolicLink()) return null;
    try {
      return await open(file, LEAF);
    } catch (error) {
      // macOS and Linux report different errors for O_NOFOLLOW on a symlink.
      if (!['ELOOP', 'EMLINK'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      return await readlink(file, { encoding: 'buffer' });
    }
  } finally {
    await parent.close();
  }
}

async function reviewGitDir(cwd: string, root: string, volume: string): Promise<string> {
  const marker = join(cwd, '.git');
  const metadata = await lstat(marker);
  if (metadata.isDirectory()) {
    const redirects = await lstat(join(marker, 'commondir')).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    });
    if (redirects === null) return '.git';
  }
  // Shared checkouts live under .sessions and point back to a checkout in the volume.
  if (
    metadata.isFile() &&
    metadata.size <= 4096 &&
    root.startsWith(join(volume, '.sessions') + '/')
  ) {
    const line = /^gitdir: (.*)\n?$/.exec(await readFile(marker, 'utf8'));
    if (line?.[1] !== undefined && isAbsolute(line[1])) {
      const target = await realpath(line[1]);
      const parts = relative(volume, target).split('/');
      if (
        target === line[1] &&
        parts.length === 4 &&
        allowedSegment(parts[0] ?? '') &&
        parts[1] === '.git' &&
        parts[2] === 'worktrees' &&
        allowedSegment(parts[3] ?? '')
      ) {
        const [backLink, commonDir] = await Promise.all([
          readFile(join(target, 'gitdir'), 'utf8'),
          readFile(join(target, 'commondir'), 'utf8'),
        ]);
        if (backLink.trimEnd() === join(root, '.git') && commonDir.trimEnd() === '../..')
          return target;
      }
    }
  }
  throw new WorkspaceError(
    'outside_workspace',
    'Repository metadata leads outside the readable workspace',
  );
}

function entryType(entry: Dirent | Stats): WorkspaceEntry['type'] {
  if (entry.isDirectory()) return 'directory';
  if (entry.isFile()) return 'file';
  if (entry.isSymbolicLink()) return 'symlink';
  return 'other';
}

async function optionalGitMarks(
  cwd: string,
  signal: AbortSignal,
  listingPath?: string,
): Promise<GitMarks | null> {
  const work = new AbortController();
  const deadline = AbortSignal.any([
    signal,
    work.signal,
    AbortSignal.timeout(GIT_MARKS_DEADLINE_MS),
  ]);
  try {
    deadline.throwIfAborted();
    return await inspectGit(cwd, deadline, true, listingPath);
  } catch {
    // Serve filesystem data even if Git cannot produce marks within its budget.
    return null;
  } finally {
    // If one Git command failed, stop its sibling as well.
    work.abort();
  }
}

async function list(
  cwd: string,
  directory: string,
  path: string,
  canonical: string,
  signal: AbortSignal,
): Promise<WorkspaceRpcResult> {
  const candidates: Dirent[] = [];
  let truncated = false;
  let scanned = 0;
  for await (const entry of await opendir(directory)) {
    signal.throwIfAborted();
    if (++scanned > MAX_SCANNED_ENTRIES) {
      truncated = true;
      break;
    }
    if (!allowedSegment(entry.name)) continue;
    const entryPath = join(path, entry.name);
    if (entryPath.length > MAX_WORKSPACE_PATH_LENGTH || secrets.redact(entryPath) !== entryPath)
      continue;
    candidates.push(entry);
  }

  if (candidates.length > MAX_WORKSPACE_LIST_ENTRIES) truncated = true;
  candidates.sort((left, right) => {
    const typeOrder = Number(right.isDirectory()) - Number(left.isDirectory());
    return typeOrder || (left.name < right.name ? -1 : Number(left.name > right.name));
  });

  const entries: WorkspaceEntry[] = [];
  for (const candidate of candidates.slice(0, MAX_WORKSPACE_LIST_ENTRIES)) {
    signal.throwIfAborted();
    const meta = await lstat(join(directory, candidate.name)).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    });
    if (!meta) continue;
    const type = entryType(meta);
    entries.push({
      name: candidate.name,
      type,
      size: meta.isFile() ? meta.size : null,
      git: null,
    });
  }
  const git = await optionalGitMarks(cwd, signal, canonical);
  if (git) {
    for (const entry of entries) {
      entry.git = git.state(join(canonical, entry.name), entry.type === 'directory');
    }
  }
  return { status: 'ok', response: { op: 'list', path, entries, truncated } };
}

async function read(
  cwd: string,
  file: FileHandle,
  request: Extract<WorkspaceRequest, { op: 'read' }>,
  canonicalPath: string,
  signal: AbortSignal,
): Promise<WorkspaceRpcResult> {
  const { path, maxBytes } = request;
  const { size } = await file.stat();
  const bytes = Buffer.alloc(Math.max(maxBytes, BINARY_SAMPLE_BYTES));
  let length = 0;
  while (length < bytes.length) {
    signal.throwIfAborted();
    const { bytesRead } = await file.read(bytes, length, bytes.length - length, length);
    if (bytesRead === 0) break;
    length += bytesRead;
  }

  const prefix = bytes.subarray(0, length);
  const git = await optionalGitMarks(cwd, signal);
  const gitState = git?.state(canonicalPath, false) ?? null;
  let text: string;
  try {
    if (prefix.subarray(0, BINARY_SAMPLE_BYTES).includes(0)) throw new Error('NUL byte');
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(prefix, {
      stream: length < size,
    });
  } catch {
    return {
      status: 'ok',
      response: {
        op: 'read',
        path,
        size,
        kind: 'binary',
        content: null,
        truncated: false,
        git: gitState,
      },
    };
  }

  // Redact the sample before cutting the returned preview, including a secret
  // that straddles the sample boundary. Redaction itself can expand the text.
  const redacted = length < size ? secrets.redactPartialTail(text) : secrets.redact(text);
  const encoded = Buffer.from(redacted);
  const content = new TextDecoder('utf-8', { ignoreBOM: true }).decode(
    encoded.subarray(0, maxBytes),
    {
      stream: encoded.length > maxBytes,
    },
  );
  return {
    status: 'ok',
    response: {
      op: 'read',
      path,
      size,
      kind: 'text',
      content,
      truncated: length < size || length > maxBytes || encoded.length > maxBytes,
      git: gitState,
    },
  };
}

/**
 * Executes one ephemeral workspace RPC within the configured workspace.
 *
 * @param dataDir - Runner volume directory.
 * @param workdir - Session working directory, or null until attached.
 * @param request - Validated workspace request.
 * @returns The protocol result, including errors without host paths or command output.
 */
export async function workspaceRpc(
  dataDir: string,
  workdir: string | null,
  request: WorkspaceRequest,
): Promise<WorkspaceRpcResult> {
  const signal = AbortSignal.timeout(REQUEST_DEADLINE_MS);
  try {
    const subdirectory = workdir === null ? null : relative(workspaceRoot(dataDir), workdir);
    if (subdirectory === null || !isWorkspacePath(subdirectory)) {
      throw new WorkspaceError('workspace_unavailable', 'Session workspace is unavailable');
    }
    if ('path' in request && secrets.redact(request.path) !== request.path) {
      throw new WorkspaceError('not_found', 'Workspace entry not found');
    }

    const dataRoot = await realpath(dataDir);
    const root = join(dataRoot, 'workspace', subdirectory);
    const workspace = await openUnder(
      dataRoot,
      join('workspace', subdirectory),
      DIRECTORY,
      signal,
    ).catch(() => {
      throw new WorkspaceError('workspace_unavailable', 'Session workspace is unavailable');
    });
    try {
      const cwd = descriptorPath(workspace, root);
      if (request.op === 'git_summary') {
        const { summary } = await inspectGit(cwd, signal, false);
        return {
          status: 'ok',
          response: {
            op: 'git_summary',
            ...summary,
            branch: summary.branch === null ? null : secrets.redact(summary.branch),
            upstream: summary.upstream === null ? null : secrets.redact(summary.upstream),
          },
        };
      }
      if ('repository' in request) {
        if (request.directory !== '' && !allowedSegment(request.directory)) {
          throw new WorkspaceError('outside_workspace', 'Invalid workspace repository');
        }
        const checkout =
          request.directory === ''
            ? workspace
            : await openUnder(cwd, request.directory, DIRECTORY, signal);
        try {
          const checkoutRoot = join(root, request.directory);
          const checkoutCwd = descriptorPath(checkout, checkoutRoot);
          const gitDir = await reviewGitDir(checkoutCwd, checkoutRoot, join(dataRoot, 'workspace'));
          if (request.op === 'review_patch') {
            if (request.path === '' || !request.path.split('/').every(allowedSegment)) {
              throw new WorkspaceError('outside_workspace', 'Invalid workspace file path');
            }
            // Deleted and historical files can be absent, but an existing symbolic
            // link must pass the same containment checks as a file preview.
            await canonicalEntry(checkoutRoot, checkoutCwd, request.path, signal).catch(
              (error: unknown) => {
                if (!['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? ''))
                  throw error;
              },
            );
          }
          return await reviewWorkspace(
            checkoutCwd,
            gitDir,
            (path) => openReviewEntry(checkoutCwd, path, signal),
            request,
            signal,
          );
        } finally {
          if (checkout !== workspace) await checkout.close();
        }
      }
      const path = await canonicalEntry(root, cwd, request.path, signal);
      const type = path === '' ? await workspace.stat() : await lstat(join(cwd, path));
      if (request.op === 'list' && !type.isDirectory()) {
        throw new WorkspaceError('not_a_directory', 'Workspace entry is not a directory');
      }
      if (request.op === 'read' && !type.isFile()) {
        throw new WorkspaceError('not_a_file', 'Workspace entry is not a regular file');
      }
      const entry = await openUnder(cwd, path, request.op === 'list' ? DIRECTORY : LEAF, signal);
      try {
        if (request.op === 'list')
          return await list(
            cwd,
            descriptorPath(entry, join(root, path)),
            request.path,
            path,
            signal,
          );
        if (!(await entry.stat()).isFile()) {
          throw new WorkspaceError('not_a_file', 'Workspace entry is not a regular file');
        }
        return await read(cwd, entry, request, path, signal);
      } finally {
        await entry.close();
      }
    } finally {
      await workspace.close();
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    const result =
      error instanceof WorkspaceError
        ? { code: error.code, message: error.message }
        : code === 'ENOENT' || code === 'ENOTDIR'
          ? { code: 'not_found' as const, message: 'Workspace entry not found' }
          : code === 'ELOOP'
            ? {
                code: 'outside_workspace' as const,
                message: 'Path leads outside the readable workspace',
              }
            : { code: 'internal' as const, message: 'Workspace request could not be completed' };
    return { status: 'error', error: result };
  }
}

/**
 * Writes text to a regular file beneath the attached workspace. Each parent
 * is opened without following symlinks before the leaf is opened.
 *
 * @param dataDir - Runner volume directory.
 * @param workdir - Session workspace.
 * @param path - Relative file path.
 * @param text - Bounded text to write.
 * @param signal - Aborted when the turn ends.
 * @param replace - When specified, replace exactly one occurrence of this text.
 */
export async function writeWorkspaceText(
  dataDir: string,
  workdir: string,
  path: string,
  text: string,
  signal: AbortSignal,
  replace?: string,
): Promise<void> {
  const subdirectory = relative(workspaceRoot(dataDir), workdir);
  if (!isWorkspacePath(subdirectory) || path === '' || !isWorkspacePath(path)) {
    throw new Error('Invalid workspace path');
  }
  const dataRoot = await realpath(dataDir);
  const parentPath = join('workspace', subdirectory, dirname(path));
  const parent = await openUnder(dataRoot, parentPath, DIRECTORY, signal);
  try {
    signal.throwIfAborted();
    const file = await open(
      join(descriptorPath(parent, join(dataRoot, parentPath)), basename(path)),
      (replace === undefined ? constants.O_WRONLY | constants.O_CREAT : constants.O_RDWR) |
        constants.O_NOFOLLOW |
        constants.O_NONBLOCK,
      0o600,
    );
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.nlink !== 1)
        throw new Error('Workspace entry is not a regular file');
      signal.throwIfAborted();
      let content = text;
      if (replace !== undefined) {
        const maximum = 65_536;
        if (stat.size > maximum) throw new Error('Workspace file is too large to edit');
        const bytes = Buffer.alloc(maximum + 1);
        let offset = 0;
        while (offset < bytes.length) {
          signal.throwIfAborted();
          const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
          if (bytesRead === 0) break;
          offset += bytesRead;
        }
        if (offset > maximum) throw new Error('Workspace file is too large to edit');
        const previous = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
          bytes.subarray(0, offset),
        );
        const first = previous.indexOf(replace);
        if (first < 0 || first !== previous.lastIndexOf(replace)) {
          throw new Error('Edit text must occur exactly once in the workspace file');
        }
        content = previous.slice(0, first) + text + previous.slice(first + replace.length);
      }
      await file.writeFile(content, { encoding: 'utf8', signal });
      await file.truncate(Buffer.byteLength(content));
    } finally {
      await file.close();
    }
  } finally {
    await parent.close();
  }
}
