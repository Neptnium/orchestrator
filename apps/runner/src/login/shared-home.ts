import { constants } from 'node:fs';
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Makes a disposable CLI home with just the shared sign-in credential.
 * @param home - The account volume, mounted read-only.
 * @param file - The credential file specified at provisioning.
 * @returns The temporary writable home.
 */
export async function sharedHome(home: string, file: string): Promise<string> {
  if (file !== '.credentials.json' && file !== 'auth.json')
    throw new Error('Unsupported shared sign-in credential file');
  const source = await open(
    join(home, file),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  const bytes = Buffer.alloc(1024 * 1024 + 1);
  let length = 0;
  try {
    if (!(await source.stat()).isFile()) throw new Error('Invalid shared sign-in credential file');
    while (length < bytes.length) {
      const { bytesRead } = await source.read(bytes, length, bytes.length - length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
  } finally {
    await source.close();
  }
  if (length === 0 || length === bytes.length)
    throw new Error('Invalid shared sign-in credential size');
  const directory = await mkdtemp(join(tmpdir(), 'shared-agent-home-'));
  try {
    await writeFile(join(directory, file), bytes.subarray(0, length), { mode: 0o600 });
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  } finally {
    bytes.fill(0);
  }
  return directory;
}
