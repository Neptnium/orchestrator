import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdtemp, open, readlink, realpath, rm, stat, type FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import { MAX_ARTIFACT_BYTES } from '@app/protocol';

const CHUNK_BYTES = 64 * 1024;
const FILE_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const OUTSIDE_WORKSPACE = 'Choose a file inside this session’s workspace.';
const TOO_LARGE = 'The file exceeds 100 MiB. Save a smaller file.';

/** Unlinked snapshot and the metadata computed from exactly those bytes. */
export interface ArtifactSnapshot {
  /** Open snapshot. The caller closes it when the upload finishes. */
  file: FileHandle;
  /** Number of bytes in the snapshot. */
  size: number;
  /** SHA-256 of the snapshot. */
  sha256: string;
}

function isWithin(root: string, path: string): boolean {
  const suffix = relative(root, path);
  return suffix !== '..' && !suffix.startsWith(`..${sep}`) && !isAbsolute(suffix);
}

async function openWorkspaceFile(
  dataDir: string,
  workdir: string,
  path: string,
): Promise<FileHandle> {
  if (!isAbsolute(path)) throw new Error(OUTSIDE_WORKSPACE);
  const dataRoot = await realpath(dataDir);
  const workspace = join(dataRoot, 'workspace');
  const root = join(dataRoot, relative(dataDir, workdir));
  if (!isWithin(workspace, root) || (await realpath(root)) !== root) {
    throw new Error('The session workspace is unavailable. Reopen the session before retrying.');
  }
  // The tool's current directory can use the physical path while the
  // runner's configured data directory uses an alias (for example on macOS).
  const inputRoot = isWithin(workdir, path) ? workdir : root;
  if (!isWithin(inputRoot, path)) throw new Error(OUTSIDE_WORKSPACE);
  const target = await realpath(join(root, relative(inputRoot, path)));
  if (!isWithin(root, target)) throw new Error(OUTSIDE_WORKSPACE);
  const file = await open(target, FILE_FLAGS);
  try {
    const info = await file.stat();
    if (!info.isFile())
      throw new Error('Choose a regular file. Directories and pipes cannot be saved.');
    if (process.platform === 'linux') {
      // Check the open descriptor: a parent symlink could have been swapped
      // after realpath and before open.
      if ((await readlink(`/proc/self/fd/${String(file.fd)}`)) !== target) {
        throw new Error(OUTSIDE_WORKSPACE);
      }
    } else {
      const current = await stat(target);
      if (
        (await realpath(target)) !== target ||
        current.ino !== info.ino ||
        current.dev !== info.dev
      ) {
        throw new Error(OUTSIDE_WORKSPACE);
      }
    }
    if (info.size > MAX_ARTIFACT_BYTES) throw new Error(TOO_LARGE);
    return file;
  } catch (error) {
    await file.close();
    throw error;
  }
}

async function openSnapshot(): Promise<FileHandle> {
  const dir = await mkdtemp(join(tmpdir(), 'runner-artifact-'));
  let file: FileHandle | undefined;
  try {
    file = await open(join(dir, 'bytes'), 'wx+', 0o600);
    // Keep only the descriptor so a runner restart leaves no artifact bytes
    // on disk and no agent command can modify them through a file path.
    await rm(dir, { recursive: true, force: true });
    return file;
  } catch (error) {
    await file?.close();
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
}

/**
 * Reads a regular workspace file into a bounded snapshot, hashing as it copies.
 *
 * @param dataDir - Runner volume directory.
 * @param workdir - Session working directory.
 * @param path - Absolute path supplied by the tool.
 * @param signal - Aborted when the request or session ends.
 * @returns Snapshot to use for every attempt.
 * @throws Error if the path is invalid or the snapshot cannot be made.
 */
export async function snapshotArtifact(
  dataDir: string,
  workdir: string,
  path: string,
  signal: AbortSignal,
): Promise<ArtifactSnapshot> {
  const source = await openWorkspaceFile(dataDir, workdir, path);
  let file: FileHandle | undefined;
  try {
    file = await openSnapshot();
    const hash = createHash('sha256');
    let size = 0;
    const buffer = Buffer.allocUnsafe(CHUNK_BYTES);
    for (;;) {
      signal.throwIfAborted();
      const { bytesRead } = await source.read(buffer);
      if (bytesRead === 0) break;
      if (size + bytesRead > MAX_ARTIFACT_BYTES) throw new Error(TOO_LARGE);
      const bytes = buffer.subarray(0, bytesRead);
      await file.writeFile(bytes);
      hash.update(bytes);
      size += bytesRead;
    }
    return { file, size, sha256: hash.digest('hex') };
  } catch (error) {
    await file?.close();
    throw error;
  } finally {
    await source.close();
  }
}
