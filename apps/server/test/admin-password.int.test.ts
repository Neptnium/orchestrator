import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthService } from '../src/auth/auth.service.js';
import { JsonLogger } from '../src/common/logger.js';
import { PLACEHOLDER_ADMIN_PASSWORD } from '../src/config/config.js';
import type { RunningServer } from '../src/server.js';
import {
  ADMIN_EMAIL,
  ApiClient,
  createTestDatabase,
  StubSandboxProvider,
  startTestServer,
  testConfig,
} from './harness.js';

const CLI = fileURLToPath(new URL('../dist/cli/reset-admin-password.js', import.meta.url));

let database: Awaited<ReturnType<typeof createTestDatabase>>;
let server: RunningServer;
let config: ReturnType<typeof testConfig>;

beforeEach(async () => {
  database = await createTestDatabase();
  // First boot with the placeholder from .env.example.
  config = testConfig(database.url, { ORCH_ADMIN_PASSWORD: PLACEHOLDER_ADMIN_PASSWORD });
  server = await startTestServer(config, new StubSandboxProvider());
});

afterEach(async () => {
  vi.restoreAllMocks();
  await server.close();
  await database.drop();
  await rm(config.blob.dir, { recursive: true, force: true });
});

describe('F11: the bootstrap password', () => {
  it('keeps warning while the stored password is the placeholder, whatever the configuration says', async () => {
    const warn = vi.spyOn(JsonLogger.prototype, 'warn');
    const admin = config.admin;
    if (admin === null) throw new Error('The admin is seeded from the environment here');
    admin.password = 'a-new-configured-password';
    try {
      await server.app.get(AuthService).seedAdmin();
    } finally {
      admin.password = PLACEHOLDER_ADMIN_PASSWORD;
    }
    expect(warn.mock.calls.some(([message]) => String(message).includes('placeholder'))).toBe(true);
    // Not silently overwritten: the configured value changed, the stored one did not.
    expect(
      (await new ApiClient(server.url).login(ADMIN_EMAIL, PLACEHOLDER_ADMIN_PASSWORD)).status,
    ).toBe(200);

    warn.mockClear();
    expect(
      (await new ApiClient(server.url).login(ADMIN_EMAIL, PLACEHOLDER_ADMIN_PASSWORD)).status,
    ).toBe(200);
    expect(warn.mock.calls.some(([message]) => String(message).includes('placeholder'))).toBe(true);
  });

  it('resets the password explicitly and revokes every login session', async () => {
    const before = new ApiClient(server.url);
    expect((await before.login(ADMIN_EMAIL, PLACEHOLDER_ADMIN_PASSWORD)).status).toBe(200);
    expect((await before.request('GET', '/api/auth/me')).status).toBe(200);

    const result = await server.app
      .get(AuthService)
      .resetPassword(ADMIN_EMAIL, 'a-strong-new-password');
    expect(result.revokedSessions).toBeGreaterThanOrEqual(1);

    expect((await before.request('GET', '/api/auth/me')).status).toBe(401);
    expect(
      (await new ApiClient(server.url).login(ADMIN_EMAIL, PLACEHOLDER_ADMIN_PASSWORD)).status,
    ).toBe(401);
    expect(
      (await new ApiClient(server.url).login(ADMIN_EMAIL, 'a-strong-new-password')).status,
    ).toBe(200);
    expect(await server.app.get(AuthService).storedPasswordIsPlaceholder(ADMIN_EMAIL)).toBe(false);
  });

  it('refuses the placeholder, short passwords and unknown accounts', async () => {
    const auth = server.app.get(AuthService);
    await expect(auth.resetPassword(ADMIN_EMAIL, PLACEHOLDER_ADMIN_PASSWORD)).rejects.toThrow(
      /placeholder/,
    );
    await expect(auth.resetPassword(ADMIN_EMAIL, 'short')).rejects.toThrow(/8 characters/);
    await expect(auth.resetPassword('nobody@example.com', 'long-enough-pass')).rejects.toThrow(
      /No account/,
    );
  });

  it('is available as a command that reads the new password from stdin', async () => {
    if (!existsSync(CLI)) throw new Error('Run `pnpm build` before the integration tests');
    const result = await new Promise<{ code: number | null; stdout: string }>((resolve, reject) => {
      const child = spawn(process.execPath, [CLI, ADMIN_EMAIL], {
        env: { ORCH_DATABASE_URL: database.url, ORCH_LOG_LEVEL: 'error' },
        stdio: ['pipe', 'pipe', 'inherit'],
      });
      let stdout = '';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (text: string) => {
        stdout += text;
      });
      child.once('error', reject);
      child.once('exit', (code) => {
        resolve({ code, stdout });
      });
      child.stdin.end('password-from-the-cli\n');
    });
    expect(result.code).toBe(0);
    expect(result.stdout).toMatch(/revoked/);
    expect(
      (await new ApiClient(server.url).login(ADMIN_EMAIL, 'password-from-the-cli')).status,
    ).toBe(200);
  });
});
