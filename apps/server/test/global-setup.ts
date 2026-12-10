import { execFileSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import pg from 'pg';
import type { TestProject } from 'vitest/node';

declare module 'vitest' {
  export interface ProvidedContext {
    /** Admin connection string of the test Postgres server (database `postgres`). */
    adminDatabaseUrl: string;
  }
}

const IMAGE = 'postgres:17.12-alpine3.25';

/**
 * Provides a Postgres server to the integration tests.
 *
 * Uses `ORCH_TEST_DATABASE_URL` when set (CI service container); otherwise
 * starts a labeled container on a random local port and removes it at the end.
 * Each test file creates its own database on this server.
 */
export default async function setup(project: TestProject): Promise<() => void> {
  const external = process.env.ORCH_TEST_DATABASE_URL;
  if (external !== undefined && external !== '') {
    const url = new URL(external);
    url.pathname = '/postgres';
    project.provide('adminDatabaseUrl', url.toString());
    return () => undefined;
  }
  const name = `orch-test-pg-${process.pid.toString()}`;
  execFileSync('docker', [
    'run',
    '-d',
    '--rm',
    '--name',
    name,
    '--label',
    'orch.managed=test',
    '-e',
    'POSTGRES_USER=orch',
    '-e',
    'POSTGRES_PASSWORD=orch',
    '-p',
    '127.0.0.1::5432',
    IMAGE,
  ]);
  const cleanup = () => {
    execFileSync('docker', ['rm', '-f', '-v', name], { stdio: 'ignore' });
  };
  try {
    const port = execFileSync('docker', ['port', name, '5432/tcp'])
      .toString()
      .trim()
      .split(':')
      .pop();
    const url = `postgres://orch:orch@127.0.0.1:${port ?? ''}/postgres`;
    for (let attempt = 0; ; attempt++) {
      const client = new pg.Client({ connectionString: url });
      try {
        await client.connect();
        await client.query('select 1');
        await client.end();
        break;
      } catch (error) {
        await client.end().catch(() => undefined);
        if (attempt > 120) throw error;
        await sleep(500);
      }
    }
    project.provide('adminDatabaseUrl', url);
  } catch (error) {
    cleanup();
    throw error;
  }
  return cleanup;
}
