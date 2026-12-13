// First-run setup: the one-time token printed in the logs, the setup routes,
// and the environment seeding path that bypasses them.
import { rm } from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hashToken, randomToken } from '../src/common/crypto.js';
import { JsonLogger } from '../src/common/logger.js';
import { secrets } from '../src/common/secrets.js';
import { PLACEHOLDER_ADMIN_PASSWORD } from '../src/config/config.js';
import { DATABASE, type Db } from '../src/db/database.js';
import type { RunningServer } from '../src/server.js';
import {
  ADMIN_EMAIL,
  ADMIN_PASSWORD,
  ApiClient,
  createTestDatabase,
  StubSandboxProvider,
  startTestServer,
  testConfig,
} from './harness.js';

// Holds password hashing (which runs after the token check, before the
// transaction) until `release`, so that concurrent setups reach the
// transaction together.
const gate = vi.hoisted(() => ({
  armed: null as { waiting: number; release: Promise<void> } | null,
}));

vi.mock('../src/auth/password.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/auth/password.js')>();
  return {
    ...actual,
    hashPassword: async (password: string): Promise<string> => {
      const armed = gate.armed;
      if (armed !== null) {
        armed.waiting++;
        await armed.release;
      }
      return actual.hashPassword(password);
    },
  };
});

/** The admin variables left empty, as compose passes them when unset: setup mode. */
const SETUP_MODE = { ORCH_ADMIN_EMAIL: '', ORCH_ADMIN_PASSWORD: '' };
const OWNER_EMAIL = 'owner@example.com';
const OWNER_PASSWORD = 'a-strong-owner-password';
const MARKER = 'FIRST-RUN SETUP';

let database: Awaited<ReturnType<typeof createTestDatabase>>;
let server: RunningServer | null = null;
let blobDirs: string[] = [];

beforeEach(async () => {
  database = await createTestDatabase();
});

afterEach(async () => {
  gate.armed = null;
  vi.restoreAllMocks();
  await server?.close();
  server = null;
  await database.drop();
  await Promise.all(blobDirs.map((dir) => rm(dir, { recursive: true, force: true })));
  blobDirs = [];
});

/**
 * (Re)starts the server on the test database and records what it writes to
 * stdout while starting.
 */
async function start(overrides: Record<string, string> = SETUP_MODE): Promise<string[]> {
  await server?.close();
  server = null;
  const config = testConfig(database.url, overrides);
  blobDirs.push(config.blob.dir);
  const lines: string[] = [];
  const write = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    lines.push(String(chunk));
    return true;
  });
  try {
    server = await startTestServer(config, new StubSandboxProvider());
  } finally {
    write.mockRestore();
  }
  return lines;
}

function running(): RunningServer {
  if (server === null) throw new Error('The server is not running');
  return server;
}

function db(): Db {
  return running().app.get<Db>(DATABASE);
}

/** Extracts the token from the setup notice; fails unless exactly one line prints it. */
function printedToken(lines: string[]): string {
  const notices = lines.filter((line) => line.includes(MARKER));
  expect(notices).toHaveLength(1);
  const token = /setup token: ([A-Za-z0-9_-]+)/.exec(notices[0] ?? '')?.[1];
  if (token === undefined) throw new Error('No token in the setup notice');
  expect(lines.filter((line) => line.includes(token))).toHaveLength(1);
  return token;
}

async function setupStatus(): Promise<unknown> {
  const response = await fetch(`${running().url}/api/setup`);
  expect(response.status).toBe(200);
  return response.json();
}

interface SetupAnswer {
  status: number;
  body: { email?: string; message?: string };
  cookie: string | null;
  retryAfter: string | null;
}

async function postSetup(body: unknown): Promise<SetupAnswer> {
  const response = await fetch(`${running().url}/api/setup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return {
    status: response.status,
    body: (await response.json()) as SetupAnswer['body'],
    cookie: response.headers.get('set-cookie')?.split(';')[0] ?? null,
    retryAfter: response.headers.get('retry-after'),
  };
}

async function userCount(): Promise<number> {
  const row = await db()
    .selectFrom('users')
    .select((eb) => eb.fn.countAll<string>().as('count'))
    .executeTakeFirstOrThrow();
  return Number(row.count);
}

describe('first-run setup token', () => {
  it('keeps the first token when a second server joins and accepts it on either server', async () => {
    const token = printedToken(await start());
    const config = testConfig(database.url, SETUP_MODE);
    blobDirs.push(config.blob.dir);
    const lines: string[] = [];
    const write = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      lines.push(String(chunk));
      return true;
    });
    const second = await startTestServer(config, new StubSandboxProvider()).finally(() => {
      write.mockRestore();
    });
    try {
      expect(lines.some((line) => line.includes(MARKER))).toBe(false);
      expect(await db().selectFrom('setup_tokens').select('token_hash').execute()).toEqual([
        { token_hash: hashToken(token) },
      ]);
      const created = await new ApiClient(second.url).request('POST', '/api/setup', {
        token,
        email: OWNER_EMAIL,
        password: OWNER_PASSWORD,
      });
      expect(created.status).toBe(200);
      expect(await setupStatus()).toEqual({ needed: false });
    } finally {
      await second.close();
    }
  });

  it('is printed once, in one marked line at any log level, and stored only as a hash', async () => {
    const lines = await start();
    const token = printedToken(lines);
    // 32 random bytes, base64url: 256 bits.
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);

    const rows = await db().selectFrom('setup_tokens').selectAll().execute();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.token_hash).toBe(hashToken(token));
    expect(JSON.stringify(rows)).not.toContain(token);
    const lifetime = (rows[0]?.expires_at.getTime() ?? 0) - Date.now();
    expect(lifetime).toBeGreaterThan(55 * 60_000);
    expect(lifetime).toBeLessThanOrEqual(60 * 60_000);

    // Anywhere else it would be logged, it is redacted.
    expect(secrets.redact(`echo ${token}`)).toBe('echo [redacted]');
    // The route says whether setup is needed, and nothing else.
    expect(await setupStatus()).toEqual({ needed: true });
    expect((await new ApiClient(running().url).request('GET', '/api/auth/me')).status).toBe(401);
  });

  it('creates the first admin, logs it in, and closes the route for good', async () => {
    const token = printedToken(await start());
    const created = await postSetup({
      token: ` ${token}\n`,
      email: 'Owner@Example.com',
      password: OWNER_PASSWORD,
    });
    expect(created.status).toBe(200);
    expect(created.body.email).toBe(OWNER_EMAIL);
    expect(created.cookie).toMatch(/^orch_sid=/);
    const me = await fetch(`${running().url}/api/auth/me`, {
      headers: { cookie: created.cookie ?? '' },
    });
    expect(await me.json()).toMatchObject({ email: OWNER_EMAIL });

    expect(await db().selectFrom('setup_tokens').selectAll().execute()).toEqual([]);
    expect(await setupStatus()).toEqual({ needed: false });
    const reused = await postSetup({
      token,
      email: 'second@example.com',
      password: OWNER_PASSWORD,
    });
    expect(reused.status).toBe(409);
    expect(reused.body.message).toMatch(/not available/);

    // After a restart: no new token, still closed, and the account logs in.
    const lines = await start();
    expect(lines.some((line) => line.includes(MARKER))).toBe(false);
    expect(await db().selectFrom('setup_tokens').selectAll().execute()).toEqual([]);
    expect(await setupStatus()).toEqual({ needed: false });
    expect(
      (await postSetup({ token, email: 'second@example.com', password: OWNER_PASSWORD })).status,
    ).toBe(409);
    expect((await new ApiClient(running().url).login(OWNER_EMAIL, OWNER_PASSWORD)).status).toBe(
      200,
    );
    expect(await userCount()).toBe(1);
  });

  it('refuses a wrong token, a token replaced by a restart and an expired token', async () => {
    const first = printedToken(await start());
    const wrong = await postSetup({
      token: randomToken(),
      email: OWNER_EMAIL,
      password: OWNER_PASSWORD,
    });
    expect(wrong).toMatchObject({
      status: 403,
      body: { message: expect.stringMatching(/^Invalid setup token\./) as unknown },
    });

    // A restart while setup is needed replaces the token.
    const second = printedToken(await start());
    expect(second).not.toBe(first);
    const replaced = await postSetup({
      token: first,
      email: OWNER_EMAIL,
      password: OWNER_PASSWORD,
    });
    expect(replaced).toMatchObject({
      status: 403,
      body: { message: expect.stringMatching(/^Invalid setup token\./) as unknown },
    });

    await db()
      .updateTable('setup_tokens')
      .set({ expires_at: new Date(Date.now() - 1000) })
      .execute();
    const expired = await postSetup({
      token: second,
      email: OWNER_EMAIL,
      password: OWNER_PASSWORD,
    });
    expect(expired.status).toBe(403);
    expect(expired.body.message).toMatch(/expired.*Restart the server/);

    expect(await userCount()).toBe(0);
    expect(await setupStatus()).toEqual({ needed: true });
  });

  it('applies the password rules of a reset and validates the body', async () => {
    const token = printedToken(await start());
    const short = await postSetup({ token, email: OWNER_EMAIL, password: 'short' });
    expect(short).toMatchObject({ status: 400 });
    expect(short.body.message).toMatch(/at least 8 characters/);
    const placeholder = await postSetup({
      token,
      email: OWNER_EMAIL,
      password: PLACEHOLDER_ADMIN_PASSWORD,
    });
    expect(placeholder).toMatchObject({ status: 400 });
    expect(placeholder.body.message).toMatch(/placeholder/);
    expect((await postSetup({ email: OWNER_EMAIL, password: OWNER_PASSWORD })).status).toBe(400);
    expect(
      (await postSetup({ token, email: 'not-an-email', password: OWNER_PASSWORD })).status,
    ).toBe(400);
    // A request without JSON is refused before anything else, as on every mutation.
    const form = await fetch(`${running().url}/api/setup`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: `token=${token}`,
    });
    expect(form.status).toBe(415);
    const crossSite = await fetch(`${running().url}/api/setup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
      body: JSON.stringify({ token, email: OWNER_EMAIL, password: OWNER_PASSWORD }),
    });
    expect(crossSite.status).toBe(403);
    expect(await userCount()).toBe(0);

    // None of these used the token or the quota.
    expect((await postSetup({ token, email: OWNER_EMAIL, password: OWNER_PASSWORD })).status).toBe(
      200,
    );
  });

  it('is throttled like login: five attempts per minute, shared through Postgres', async () => {
    const token = printedToken(await start());
    for (let attempt = 0; attempt < 5; attempt++) {
      const wrong = await postSetup({
        token: randomToken(),
        email: OWNER_EMAIL,
        password: OWNER_PASSWORD,
      });
      expect(wrong.status).toBe(403);
    }
    // Even the right token waits for the window to end.
    const throttled = await postSetup({ token, email: OWNER_EMAIL, password: OWNER_PASSWORD });
    expect(throttled).toMatchObject({ status: 429, retryAfter: '60' });
    expect(throttled.body.message).toMatch(/Too many setup attempts/);
    // The quota survives a restart (it lives in Postgres, like the token).
    const lines = await start();
    const renewed = printedToken(lines);
    expect(
      (await postSetup({ token: renewed, email: OWNER_EMAIL, password: OWNER_PASSWORD })).status,
    ).toBe(429);
    expect(await userCount()).toBe(0);

    // Once the window has passed, the token works.
    await db()
      .updateTable('login_attempts')
      .set({ expires_at: new Date(Date.now() - 1000) })
      .execute();
    expect(
      (await postSetup({ token: renewed, email: OWNER_EMAIL, password: OWNER_PASSWORD })).status,
    ).toBe(200);
  });

  it('creates one admin, never two, from concurrent setups; a fifth one finds no free slot', async () => {
    const token = printedToken(await start());
    let release: () => void = () => undefined;
    const armed = {
      waiting: 0,
      release: new Promise<void>((resolve) => {
        release = resolve;
      }),
    };
    gate.armed = armed;
    const emails = [1, 2, 3, 4].map((n) => `owner${String(n)}@example.com`);
    const pending = emails.map((email) => postSetup({ token, email, password: OWNER_PASSWORD }));
    // All four passed the token check and hold a slot.
    await vi.waitFor(
      () => {
        expect(armed.waiting).toBe(4);
      },
      { timeout: 10_000 },
    );
    const busy = await postSetup({ token, email: OWNER_EMAIL, password: OWNER_PASSWORD });
    expect(busy).toMatchObject({ status: 429, retryAfter: '1' });

    release();
    const answers = await Promise.all(pending);
    const statuses = answers.map((answer) => answer.status).sort();
    expect(statuses).toEqual([200, 409, 409, 409]);
    expect(await userCount()).toBe(1);
    const winner = answers.find((answer) => answer.status === 200);
    const users = await db().selectFrom('users').select('email').execute();
    expect(users).toEqual([{ email: winner?.body.email }]);
    expect(await db().selectFrom('setup_tokens').selectAll().execute()).toEqual([]);
  });
});

describe('admin seeded from the environment', () => {
  it('creates no token and keeps the setup route closed', async () => {
    const lines = await start({});
    expect(lines.some((line) => line.includes(MARKER))).toBe(false);
    expect(await db().selectFrom('setup_tokens').selectAll().execute()).toEqual([]);
    expect(await setupStatus()).toEqual({ needed: false });
    const refused = await postSetup({
      token: randomToken(),
      email: OWNER_EMAIL,
      password: OWNER_PASSWORD,
    });
    expect(refused.status).toBe(409);
    expect((await new ApiClient(running().url).login(ADMIN_EMAIL, ADMIN_PASSWORD)).status).toBe(
      200,
    );
  });

  it('removes a token left by an earlier boot in setup mode', async () => {
    const token = printedToken(await start());
    await start({});
    expect(await db().selectFrom('setup_tokens').selectAll().execute()).toEqual([]);
    expect((await postSetup({ token, email: OWNER_EMAIL, password: OWNER_PASSWORD })).status).toBe(
      409,
    );
    expect(await userCount()).toBe(1);
  });

  it('keeps an existing installation working once the variables are removed, warning about the placeholder', async () => {
    // Seeded by the former compose defaults, then upgraded with the variables empty.
    await start({ ORCH_ADMIN_PASSWORD: PLACEHOLDER_ADMIN_PASSWORD });
    const warn = vi.spyOn(JsonLogger.prototype, 'warn');
    const lines = await start();
    expect(lines.some((line) => line.includes(MARKER))).toBe(false);
    expect(
      warn.mock.calls.some(
        ([message]) =>
          String(message).includes('placeholder') && String(message).includes(ADMIN_EMAIL),
      ),
    ).toBe(true);
    expect(await setupStatus()).toEqual({ needed: false });
    expect(
      (await new ApiClient(running().url).login(ADMIN_EMAIL, PLACEHOLDER_ADMIN_PASSWORD)).status,
    ).toBe(200);
  });
});
