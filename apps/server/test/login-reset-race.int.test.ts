// F11 (review round 1): a login that verified the old password must not
// open a session that outlives a password reset committed meanwhile.
import { rm } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AuthService } from '../src/auth/auth.service.js';
import type { RunningServer } from '../src/server.js';
import {
  ADMIN_EMAIL,
  ADMIN_PASSWORD,
  createTestDatabase,
  StubSandboxProvider,
  startTestServer,
  testConfig,
} from './harness.js';

// Pauses the next password verification after it succeeded, until released:
// the window between a login's check of the stored hash and its insert.
const pause = vi.hoisted(() => ({
  armed: null as { reached: () => void; release: Promise<void> } | null,
}));

vi.mock('../src/auth/password.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/auth/password.js')>();
  return {
    ...actual,
    verifyPassword: async (password: string, encoded: string): Promise<boolean> => {
      const valid = await actual.verifyPassword(password, encoded);
      const armed = pause.armed;
      if (armed !== null) {
        pause.armed = null;
        armed.reached();
        await armed.release;
      }
      return valid;
    },
  };
});

let database: Awaited<ReturnType<typeof createTestDatabase>>;
let server: RunningServer;
let config: ReturnType<typeof testConfig>;

beforeAll(async () => {
  database = await createTestDatabase();
  config = testConfig(database.url);
  server = await startTestServer(config, new StubSandboxProvider());
});

afterAll(async () => {
  await server.close();
  await database.drop();
  await rm(config.blob.dir, { recursive: true, force: true });
});

describe('F11: login and password reset', () => {
  it('gives no lasting session to a login that checked the old password before a reset', async () => {
    const auth = server.app.get(AuthService);
    let reached: () => void = () => undefined;
    let release: () => void = () => undefined;
    const verified = new Promise<void>((resolve) => {
      reached = resolve;
    });
    pause.armed = {
      reached: () => {
        reached();
      },
      release: new Promise<void>((resolve) => {
        release = resolve;
      }),
    };

    const login = auth.login(ADMIN_EMAIL, ADMIN_PASSWORD, '127.0.0.1');
    await verified; // The old password was read and verified.
    await auth.resetPassword(ADMIN_EMAIL, 'a-brand-new-password');
    release();
    const result = await login;

    // Refused, or at least its session did not survive the reset.
    if (result !== null) expect(await auth.userForToken(result.token)).toBeNull();
    expect(await auth.login(ADMIN_EMAIL, ADMIN_PASSWORD, '127.0.0.1')).toBeNull();
    const fresh = await auth.login(ADMIN_EMAIL, 'a-brand-new-password', '127.0.0.1');
    expect(fresh).not.toBeNull();
    expect(await auth.userForToken(fresh?.token ?? '')).toMatchObject({ email: ADMIN_EMAIL });
  });
});
