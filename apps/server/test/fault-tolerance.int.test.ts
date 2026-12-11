import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase } from './harness.js';

// The child imports the built server: integration tests run after `pnpm build` (CI does).
const DIST = fileURLToPath(new URL('../dist/runner-gateway/runner-gateway.js', import.meta.url));

let database: Awaited<ReturnType<typeof createTestDatabase>>;

beforeAll(async () => {
  if (!existsSync(DIST)) throw new Error('Run `pnpm build` before the integration tests');
  database = await createTestDatabase();
});

afterAll(async () => {
  await database.drop();
});

function runChild(
  mode: 'upgrade' | 'pool' | 'busy',
): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [fileURLToPath(new URL('./fixtures/fault-child.mjs', import.meta.url)), mode],
      { env: { FAULT_TEST_DATABASE_URL: database.url }, stdio: ['ignore', 'ignore', 'pipe'] },
    );
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (text: string) => {
      stderr += text;
    });
    child.once('error', reject);
    child.once('exit', (code) => {
      resolve({ code, stderr });
    });
  });
}

describe('F04: faults that used to terminate the server', () => {
  it('survives a malformed runner upgrade URL', async () => {
    const result = await runChild('upgrade');
    expect(result.stderr).not.toContain('ERR_INVALID_URL');
    expect(result.code).toBe(0);
  });

  it('survives the loss of an idle database connection and recovers', async () => {
    const result = await runChild('pool');
    expect(result.stderr).not.toContain("Unhandled 'error' event");
    expect(result.code).toBe(0);
  });

  it('survives the loss of a connection held by a transaction and recovers', async () => {
    const result = await runChild('busy');
    expect(result.stderr).not.toContain("Unhandled 'error' event");
    expect(result.code).toBe(0);
  });
});
