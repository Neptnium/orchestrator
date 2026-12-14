import { IdSchema } from '@app/protocol';
import { mkdir, open, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { workspaceRoot } from '../session/workspace.js';

function markerDirectory(dataDir: string): string {
  return join(dataDir, 'runner', 'workspaces');
}

/**
 * Records the prepared directory independently of the session buffer.
 * @param dataDir - Sandbox's mounted storage root.
 * @param sessionId - Session that owns the directory.
 * @param workdir - Prepared agent working directory.
 */
export async function rememberWorkspace(
  dataDir: string,
  sessionId: string,
  workdir: string,
): Promise<void> {
  const marker = join(markerDirectory(dataDir), sessionId);
  await mkdir(dirname(marker), { recursive: true });
  const temporary = `${marker}.tmp`;
  await writeFile(temporary, workdir, { flush: true });
  await rename(temporary, marker);
  const directory = await open(dirname(marker), 'r');
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}

/**
 * Reads a surviving workdir, checking that it is still under the workspace root.
 * @param dataDir - Sandbox's mounted storage root.
 * @param sessionId - Session to resume.
 * @param folders - Checkout folders a multi-repository workspace must still have.
 * @returns The usable directory, or null when it disappeared.
 */
export async function recoverWorkspace(
  dataDir: string,
  sessionId: string,
  folders: readonly string[] = [],
): Promise<string | null> {
  const marker = join(markerDirectory(dataDir), sessionId);
  try {
    const workdir = await readFile(marker, 'utf8');
    const path = relative(workspaceRoot(dataDir), workdir);
    if (!isAbsolute(workdir) || isAbsolute(path) || path === '..' || path.startsWith(`..${sep}`)) {
      return null;
    }
    if (!(await stat(workdir)).isDirectory()) return null;
    for (const folder of folders) await stat(join(workdir, folder, '.git'));
    return workdir;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      if (folders.length > 0) await rm(marker, { force: true });
      return null;
    }
    throw error;
  }
}

/**
 * Enumerates surviving workspaces for the runner hello, even when their buffers are missing.
 * @param dataDir - Sandbox's mounted storage root.
 * @returns Session ids with usable workspace markers.
 */
export async function recoveryWorkspaces(dataDir: string): Promise<string[]> {
  let entries: string[];
  try {
    entries = await readdir(markerDirectory(dataDir));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const ids = entries.filter((entry) => IdSchema.safeParse(entry).success);
  const paths = await Promise.all(ids.map((id) => recoverWorkspace(dataDir, id)));
  return ids.filter((_, index) => paths[index] !== null);
}
