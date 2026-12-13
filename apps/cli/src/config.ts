import { constants } from 'node:fs';
import { mkdir, mkdtemp, open, rename, rm, writeFile } from 'node:fs/promises';
import { homedir, platform } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { APP_SLUG } from '@app/protocol';

interface Credentials {
  url: string;
  token: string;
}

/**
 * Finds the user's CLI configuration directory.
 * @param env - Environment providing platform configuration overrides.
 * @returns The application-specific directory.
 */
export function configDirectory(env: NodeJS.ProcessEnv): string {
  if (env.XDG_CONFIG_HOME && isAbsolute(env.XDG_CONFIG_HOME)) {
    return join(env.XDG_CONFIG_HOME, APP_SLUG);
  }
  if (platform() === 'win32' && env.APPDATA && isAbsolute(env.APPDATA)) {
    return join(env.APPDATA, APP_SLUG);
  }
  return join(homedir(), '.config', APP_SLUG);
}

const filename = 'credentials.json';

/**
 * Reads CLI credentials, keeping saved tokens tied to their server URL.
 * @param env - CLI environment.
 * @returns The effective server URL and token, or any provided subset.
 */
export async function readCredentials(env: NodeJS.ProcessEnv): Promise<Partial<Credentials>> {
  if (env.ORCH_URL !== undefined && env.ORCH_TOKEN !== undefined) {
    return { url: env.ORCH_URL, token: env.ORCH_TOKEN };
  }
  const path = join(configDirectory(env), filename);
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || (platform() !== 'win32' && (stat.mode & 0o077) !== 0)) {
        throw new Error('Invalid credentials file');
      }
      const value: unknown = JSON.parse(await file.readFile({ encoding: 'utf8' }));
      if (
        value === null ||
        typeof value !== 'object' ||
        !('url' in value) ||
        typeof value.url !== 'string' ||
        !('token' in value) ||
        typeof value.token !== 'string'
      ) {
        throw new Error('Invalid credentials file');
      }
      if (env.ORCH_URL !== undefined && env.ORCH_URL !== value.url) {
        return { url: env.ORCH_URL };
      }
      return { url: value.url, token: env.ORCH_TOKEN ?? value.token };
    } finally {
      await file.close();
    }
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
      throw new Error(
        'Could not read the CLI credentials file. Check its permissions or log in again.',
        { cause: error },
      );
    }
    return { url: env.ORCH_URL, token: env.ORCH_TOKEN };
  }
}

/**
 * Atomically replaces the CLI credentials file with an owner-only file.
 * @param env - CLI environment.
 * @param credentials - Server and token to persist.
 */
export async function saveCredentials(
  env: NodeJS.ProcessEnv,
  credentials: Credentials,
): Promise<void> {
  const directory = configDirectory(env);
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const staging = await mkdtemp(join(directory, 'login-'));
    try {
      const temporary = join(staging, filename);
      await writeFile(temporary, JSON.stringify(credentials), {
        encoding: 'utf8',
        flag: 'wx',
        mode: 0o600,
      });
      await rename(temporary, join(directory, filename));
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  } catch {
    throw new Error('Could not save the CLI credentials.');
  }
}

/**
 * Removes the CLI's saved credentials.
 * @param env - CLI environment.
 */
export async function clearCredentials(env: NodeJS.ProcessEnv): Promise<void> {
  try {
    await rm(join(configDirectory(env), filename), { force: true });
  } catch {
    throw new Error('Could not remove the CLI credentials.');
  }
}
