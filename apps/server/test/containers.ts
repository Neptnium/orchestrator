import { execFileSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';

/** Redis for the tests (exact tag and digest). */
export const REDIS_IMAGE =
  'redis:8.2.3-alpine3.22@sha256:08ad0b1d280850169a790dba1393ff7a90aef951fc19632cf4d3ce4f78e679ba';

/**
 * MinIO for the tests (exact tag and digest). Upstream stopped publishing
 * images; this is Pigsty's community build of the same server.
 */
export const MINIO_IMAGE =
  'pgsty/minio:RELEASE.2026-08-04T00-00-00Z@sha256:b6bfe7239bfc83fb90d31612d9704d86039dd714f7904b3f1ad68f211e602372';

/** Credentials of the test MinIO (a throwaway container on a loopback port). */
export const MINIO_USER = 'orchtest';
/** Password of the test MinIO. */
export const MINIO_PASSWORD = 'orchtest-not-a-secret';

/** A container a test started; `stop` removes it. */
export interface TestContainer {
  /** Docker name. */
  name: string;
  /** Host port of the container's service, on 127.0.0.1. */
  port: number;
  /** Removes the container and its anonymous volumes. */
  stop: () => void;
}

/**
 * Starts a labeled container (`orch.managed=test`, removed on stop) with one
 * port published on a random loopback port, and waits until `ready` says so.
 *
 * @param image - Image, with its digest.
 * @param port - The container port to publish.
 * @param args - Environment flags and the command.
 * @param ready - Resolves true once the service answers.
 * @returns The container.
 * @throws Error when the service is not ready in 60 seconds (the container is removed).
 */
export async function startContainer(
  image: string,
  port: number,
  args: { env?: Record<string, string>; command?: string[] },
  ready: (port: number) => Promise<boolean>,
): Promise<TestContainer> {
  const name = `orch-test-${String(port)}-${process.pid.toString()}-${Math.random().toString(36).slice(2, 8)}`;
  const env = Object.entries(args.env ?? {}).flatMap(([key, value]) => ['-e', `${key}=${value}`]);
  execFileSync('docker', [
    'run',
    '-d',
    '--rm',
    '--name',
    name,
    '--label',
    'orch.managed=test',
    ...env,
    '-p',
    `127.0.0.1::${String(port)}`,
    image,
    ...(args.command ?? []),
  ]);
  const stop = (): void => {
    execFileSync('docker', ['rm', '-f', '-v', name], { stdio: 'ignore' });
  };
  try {
    const published = Number(
      execFileSync('docker', ['port', name, `${String(port)}/tcp`])
        .toString()
        .trim()
        .split('\n')[0]
        ?.split(':')
        .pop(),
    );
    const deadline = Date.now() + 60_000;
    while (!(await ready(published).catch(() => false))) {
      if (Date.now() > deadline) throw new Error(`${image} did not become ready`);
      await sleep(250);
    }
    return { name, port: published, stop };
  } catch (error) {
    stop();
    throw error;
  }
}

/**
 * Starts Redis.
 *
 * @returns The container; its URL is `redis://127.0.0.1:<port>`.
 */
export function startRedis(): Promise<TestContainer> {
  return startContainer(REDIS_IMAGE, 6379, {}, async (port) => {
    const { Redis } = await import('ioredis');
    const client = new Redis(port, '127.0.0.1', { lazyConnect: true, maxRetriesPerRequest: 0 });
    client.on('error', () => undefined);
    try {
      await client.connect();
      await client.ping();
      return true;
    } finally {
      client.disconnect();
    }
  });
}

/**
 * Starts MinIO.
 *
 * @returns The container; its endpoint is `http://127.0.0.1:<port>`.
 */
export function startMinio(): Promise<TestContainer> {
  return startContainer(
    MINIO_IMAGE,
    9000,
    {
      env: { MINIO_ROOT_USER: MINIO_USER, MINIO_ROOT_PASSWORD: MINIO_PASSWORD },
      command: ['server', '/data'],
    },
    async (port) => (await fetch(`http://127.0.0.1:${String(port)}/minio/health/ready`)).ok,
  );
}

/**
 * Runs a command in a test container.
 *
 * @param container - The container.
 * @param command - The command and its arguments.
 * @returns Its output.
 */
export function execIn(container: TestContainer, command: string[]): string {
  return execFileSync('docker', ['exec', container.name, ...command]).toString();
}
