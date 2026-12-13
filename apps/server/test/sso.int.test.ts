// Single sign-on with OpenID Connect against the fake provider of
// `fake-oidc.ts`: the provider settings (discovery, sealed secret), and the
// sign-in (PKCE, state, nonce, ID token validation, linking, just-in-time
// accounts, refusals), with the login sessions it opens.
import { randomBytes, randomUUID } from 'node:crypto';
import {
  type CreateSsoProviderRequest,
  DEFAULT_ORGANIZATION_SLUG,
  type Me,
  type OrganizationSummary,
  type Project,
  ssoCallbackPath,
  type SsoLoginOptions,
  type SsoProvider,
  ssoStartPath,
} from '@app/protocol';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { hashPassword } from '../src/auth/password.js';
import { secrets } from '../src/common/secrets.js';
import { DataRetentionWorker } from '../src/data-lifecycle/data-retention.js';
import { DATABASE, type Db } from '../src/db/database.js';
import type { RunningServer } from '../src/server.js';
import { FakeOidcProvider } from './fake-oidc.js';
import {
  ADMIN_EMAIL,
  ADMIN_PASSWORD,
  ApiClient,
  createTestDatabase,
  StubSandboxProvider,
  startTestServer,
  testConfig,
} from './harness.js';

/** A random environment key (the base64 of 32 bytes). */
function randomKey(): string {
  return randomBytes(32).toString('base64');
}

const KEY = randomKey();
/** A second key, for the rotation at restart. */
const NEXT_KEY = randomKey();

/** Configuration of every server of this file: a key, and the loopback peer trusted for `X-Real-IP`. */
const OVERRIDES = { ORCH_ENVIRONMENT_KEY: KEY, ORCH_TRUSTED_PROXIES: '127.0.0.1' };

let database: Awaited<ReturnType<typeof createTestDatabase>>;
let server: RunningServer;
let db: Db;
let admin: ApiClient;
let fake: FakeOidcProvider;
/** Distinct client addresses, so the sign-in quota of one browser does not stop the others. */
let nextAddress = 1;

/**
 * A browser: a cookie jar (every cookie sent everywhere, enough here), its
 * own client address, and redirects left to the test.
 */
class Browser {
  private readonly cookies = new Map<string, string>();
  readonly address = `198.51.100.${String(nextAddress++)}`;

  /**
   * Sends a request.
   *
   * @param method - HTTP method.
   * @param target - A path of the server, or an absolute URL.
   * @param body - JSON body.
   * @returns The response.
   */
  async request(method: string, target: string, body?: unknown): Promise<Response> {
    const url = target.startsWith('http') ? target : `${server.url}${target}`;
    const cookie = [...this.cookies].map(([name, value]) => `${name}=${value}`).join('; ');
    const response = await fetch(url, {
      method,
      redirect: 'manual',
      headers: {
        'x-real-ip': this.address,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(cookie === '' ? {} : { cookie }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    for (const line of response.headers.getSetCookie()) {
      const [pair = ''] = line.split(';');
      const name = pair.slice(0, pair.indexOf('='));
      const value = pair.slice(pair.indexOf('=') + 1);
      if (value === '' || /expires=Thu, 01 Jan 1970/i.test(line)) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
    return response;
  }

  /** Whether the browser holds a cookie. */
  has(name: string): boolean {
    return this.cookies.has(name);
  }

  /**
   * Starts a sign-in.
   *
   * @param slug - Provider slug.
   * @param body - Start body.
   * @returns The authorization URL.
   */
  async start(slug: string, body: unknown = {}): Promise<string> {
    const response = await this.request('POST', ssoStartPath(slug), body);
    const text = await response.text();
    if (response.status !== 200) throw new Error(`start -> ${String(response.status)}: ${text}`);
    return (JSON.parse(text) as { authorizationUrl: string }).authorizationUrl;
  }

  /**
   * Follows a callback URL.
   *
   * @param callbackUrl - Where the provider sends the browser back.
   * @returns The status and where the server sends the browser (path and query).
   */
  async callback(callbackUrl: string): Promise<{ status: number; location: string }> {
    const response = await this.request('GET', callbackUrl);
    await response.text();
    const location = new URL(response.headers.get('location') ?? '', server.url);
    return { status: response.status, location: `${location.pathname}${location.search}` };
  }

  /**
   * Signs in from start to callback.
   *
   * @param provider - The fake provider.
   * @param slug - Provider slug.
   * @param options - Start body, an error at the provider.
   * @returns Where the server sends the browser.
   */
  async signIn(
    provider: FakeOidcProvider,
    slug: string,
    options: { body?: unknown; error?: string } = {},
  ): Promise<string> {
    const authorizationUrl = await this.start(slug, options.body ?? {});
    const result = await this.callback(
      provider.authorize(authorizationUrl, { error: options.error }),
    );
    expect(result.status).toBe(303);
    return result.location;
  }

  /** The logged-in account, or null. */
  async me(): Promise<Me | null> {
    const response = await this.request('GET', '/api/auth/me');
    return response.status === 200 ? ((await response.json()) as Me) : null;
  }
}

/**
 * Registers a client at a fake provider and adds the provider on the server.
 *
 * @param provider - The fake provider.
 * @param slug - The slug.
 * @param overrides - Fields of the request.
 * @returns The provider and the client's secret.
 */
async function addProvider(
  provider: FakeOidcProvider,
  slug: string,
  overrides: Partial<CreateSsoProviderRequest> = {},
): Promise<SsoProvider> {
  const clientId = `client-${slug}`;
  const clientSecret = overrides.clientSecret ?? `fake-client-secret-${randomUUID()}`;
  provider.addClient({
    clientId,
    clientSecret,
    redirectUris: [`${server.url}${ssoCallbackPath(slug)}`],
  });
  return admin.json<SsoProvider>(
    'POST',
    '/api/sso/providers',
    {
      slug,
      displayName: `Fake ${slug}`,
      issuer: provider.issuer,
      clientId,
      clientSecret,
      allowedDomains: ['acme.test'],
      ...overrides,
    },
    [201],
  );
}

/**
 * Creates an account with a password.
 *
 * @param email - Email.
 * @param password - Password.
 * @returns Its id.
 */
async function createUser(email: string, password: string): Promise<string> {
  const id = randomUUID();
  await db
    .insertInto('users')
    .values({ id, email, password_hash: await hashPassword(password) })
    .execute();
  return id;
}

/**
 * Logs in with a password from a fresh browser.
 *
 * @param email - Email.
 * @param password - Password.
 * @returns The response.
 */
function passwordLogin(email: string, password: string): Promise<Response> {
  return new Browser().request('POST', '/api/auth/login', { email, password });
}

beforeAll(async () => {
  database = await createTestDatabase();
  server = await startTestServer(testConfig(database.url, OVERRIDES), new StubSandboxProvider());
  db = server.app.get<Db>(DATABASE);
  admin = new ApiClient(server.url);
  await admin.login();
  fake = await FakeOidcProvider.start();
  await addProvider(fake, 'acme');
});

afterAll(async () => {
  await server.close();
  await fake.stop();
  await database.drop();
});

describe('provider settings', () => {
  it('reads the discovery document, seals the client secret and never answers it', async () => {
    const other = await FakeOidcProvider.start({ path: '/realms/corp' });
    try {
      const discoveryBefore = other.requests.discovery;
      const created = await addProvider(other, 'corp', {
        issuer: `${other.issuer}/`,
        clientSecret: 'fake-client-secret-1',
        allowedDomains: [' Corp.TEST ', 'corp.test'],
      });
      expect(other.requests.discovery).toBe(discoveryBefore + 1);
      expect(created).toMatchObject({
        slug: 'corp',
        displayName: 'Fake corp',
        issuer: other.issuer,
        clientId: 'client-corp',
        allowedDomains: ['corp.test'],
        passwordLogin: true,
        callbackUrl: `${server.url}/api/auth/sso/corp/callback`,
        linkedAccounts: 0,
      });
      const listed = await admin.request('GET', '/api/sso/providers');
      expect(listed.headers.get('cache-control')).toBe('no-store');
      const text = await listed.text();
      expect(text).not.toContain('fake-client-secret-1');
      expect((JSON.parse(text) as SsoProvider[]).map((provider) => provider.slug)).toContain(
        'corp',
      );
      const row = await db
        .selectFrom('sso_providers')
        .select(['client_secret_sealed', 'client_secret_key_id'])
        .where('slug', '=', 'corp')
        .executeTakeFirstOrThrow();
      expect(row.client_secret_sealed.includes(Buffer.from('fake-client-secret-1'))).toBe(false);
      expect(row.client_secret_key_id).toMatch(/^[0-9a-f]{16}$/);

      const options = (await (
        await new Browser().request('GET', '/api/auth/sso')
      ).json()) as SsoLoginOptions;
      expect(options.providers).toContainEqual({ slug: 'corp', displayName: 'Fake corp' });
      await admin.json('DELETE', `/api/sso/providers/${created.id}`, undefined, [204]);
    } finally {
      await other.stop();
    }
  });

  it('refuses a provider whose discovery fails or is not acceptable', async () => {
    const other = await FakeOidcProvider.start();
    try {
      other.addClient({ clientId: 'c', clientSecret: 's', redirectUris: [] });
      const attempt = (issuer: string) =>
        admin.request('POST', '/api/sso/providers', {
          slug: 'broken',
          displayName: 'Broken',
          issuer,
          clientId: 'c',
          clientSecret: 's',
        });
      const expectRefused = async (issuer: string, message: RegExp) => {
        const response = await attempt(issuer);
        const body = (await response.json()) as { code: string; message: string };
        expect(response.status).toBe(422);
        expect(body.code).toBe('discovery_failed');
        expect(body.message).toMatch(message);
      };
      await expectRefused('http://127.0.0.1:1', /could not be reached/);
      other.discoveryStatus = 404;
      await expectRefused(other.issuer, /HTTP 404/);
      other.discoveryStatus = null;
      other.discoveryOverrides = { issuer: 'https://elsewhere.example.com' };
      await expectRefused(other.issuer, /announces the issuer https:\/\/elsewhere/);
      other.discoveryOverrides = { code_challenge_methods_supported: ['plain'] };
      await expectRefused(other.issuer, /PKCE with S256/);
      other.discoveryOverrides = { id_token_signing_alg_values_supported: ['HS256'] };
      await expectRefused(other.issuer, /asymmetric algorithm/);
      other.discoveryOverrides = { token_endpoint: 'http://idp.example.com/token' };
      await expectRefused(other.issuer, /token_endpoint must be an https/);
      other.discoveryOverrides = { jwks_uri: undefined };
      await expectRefused(other.issuer, /jwks_uri/);

      const bad = await attempt('http://idp.example.com');
      expect(bad.status).toBe(400);
      expect(
        await db.selectFrom('sso_providers').select('id').where('slug', '=', 'broken').execute(),
      ).toEqual([]);
    } finally {
      await other.stop();
    }
  });

  it('refuses a taken slug, a second provider for one issuer and client, and non-admins', async () => {
    const taken = await admin.request('POST', '/api/sso/providers', {
      slug: 'acme',
      displayName: 'Again',
      issuer: fake.issuer,
      clientId: 'another-client',
      clientSecret: 's',
    });
    expect(taken.status).toBe(409);
    expect(((await taken.json()) as { code: string }).code).toBe('already_exists');
    const same = await admin.request('POST', '/api/sso/providers', {
      slug: 'acme-two',
      displayName: 'Again',
      issuer: fake.issuer,
      clientId: 'client-acme',
      clientSecret: 's',
    });
    expect(same.status).toBe(409);

    await createUser('member@example.com', 'member-password');
    const member = new ApiClient(server.url);
    await member.login('member@example.com', 'member-password');
    for (const [method, path] of [
      ['GET', '/api/sso/providers'],
      ['GET', '/api/sso/options'],
      ['POST', '/api/sso/providers'],
    ] as const) {
      const response = await member.request(method, path, method === 'POST' ? {} : undefined);
      expect(response.status, `${method} ${path}`).toBe(403);
      expect(((await response.json()) as { code: string }).code).toBe('admin_required');
    }
    const anonymous = await new Browser().request('GET', '/api/sso/providers');
    expect(anonymous.status).toBe(401);
  });

  it('answers the options of the settings page', async () => {
    expect(await admin.json('GET', '/api/sso/options')).toEqual({
      publicOrigin: server.url,
      encryptionAvailable: true,
    });
  });
});

describe('sign-in', () => {
  it('provisions an allowed identity as a member and enforces that role', async () => {
    fake.signIn({ sub: 'jit-1', email: 'New.User@ACME.test', emailVerified: true });
    const browser = new Browser();
    expect(await browser.signIn(fake, 'acme')).toBe('/');
    const me = await browser.me();
    expect(me).toMatchObject({
      email: 'new.user@acme.test',
      admin: false,
      currentOrganization: { slug: DEFAULT_ORGANIZATION_SLUG, role: 'member' },
    });
    const project = await admin.json<Project>('POST', '/api/projects', {
      name: 'SSO role fixture',
      repoUrl: 'https://example.test/team/repo',
    });
    const path = `/api/projects/${project.id}`;
    expect((await browser.request('GET', path)).status).toBe(200);
    const denied = await browser.request('PATCH', path, { name: 'Member edit' });
    expect(denied.status).toBe(403);
    expect(await denied.json()).toMatchObject({ code: 'role_required', requiredRole: 'admin' });
    const session = await browser.request('POST', '/api/sessions', {
      name: 'Member session',
      projectId: project.id,
    });
    expect(session.status).toBe(201);
    expect(await session.json()).toMatchObject({ projectId: project.id });
    await expect(
      db
        .selectFrom('audit_events')
        .select(['actor_user_id', 'outcome', 'metadata'])
        .where('action', '=', 'sso.login')
        .where('target_id', '=', me?.id ?? '')
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({
      actor_user_id: me?.id,
      outcome: 'success',
      metadata: { provider: 'acme' },
    });
    const user = await db
      .selectFrom('users')
      .select(['id', 'password_hash'])
      .where('email', '=', 'new.user@acme.test')
      .executeTakeFirstOrThrow();
    expect(user.password_hash).toBeNull();
    const identity = await db
      .selectFrom('sso_identities')
      .selectAll()
      .where('subject', '=', 'jit-1')
      .executeTakeFirstOrThrow();
    expect(identity.user_id).toBe(user.id);

    // An account without a password cannot log in with one.
    const login = await passwordLogin('new.user@acme.test', 'any-password');
    expect(login.status).toBe(401);
    // Logout ends the session like any other.
    expect((await browser.request('POST', '/api/auth/logout')).status).toBe(204);
    expect(await browser.me()).toBeNull();

    // A second sign-in reuses the account.
    const again = new Browser();
    await again.signIn(fake, 'acme');
    expect((await again.me())?.id).toBe(user.id);
  });

  it('provisions into the same default organization after its slug is changed and reused', async () => {
    const account = await admin.json<Me>('GET', '/api/auth/me');
    const original = account.currentOrganization;
    if (original == null) throw new Error('No default organization');
    const path = `/api/organizations/${original.id}`;
    await admin.json('PATCH', path, { slug: 'renamed-default' });
    let separate: OrganizationSummary | undefined;
    try {
      separate = await admin.json<OrganizationSummary>('POST', '/api/organizations', {
        name: 'Separate organization',
        slug: DEFAULT_ORGANIZATION_SLUG,
      });
      fake.signIn({
        sub: 'jit-after-rename',
        email: 'new-after-rename@acme.test',
        emailVerified: true,
      });
      const browser = new Browser();
      expect(await browser.signIn(fake, 'acme')).toBe('/');
      expect(await browser.me()).toMatchObject({
        currentOrganization: { id: original.id, slug: 'renamed-default', role: 'member' },
      });
    } finally {
      if (separate !== undefined) {
        await admin.json('DELETE', `/api/organizations/${separate.id}`, undefined, [204]);
        await db
          .updateTable('organizations')
          .set({ delete_at: sql<Date>`now() - interval '1 minute'` })
          .where('id', '=', separate.id)
          .execute();
        await server.app.get(DataRetentionWorker).sweep();
      }
      await admin.json('PATCH', path, { slug: DEFAULT_ORGANIZATION_SLUG });
    }
  });

  it('refuses a new account whose domain is not allowed, with a clear code', async () => {
    fake.signIn({ sub: 'outsider', email: 'someone@other.test', emailVerified: true });
    const browser = new Browser();
    expect(await browser.signIn(fake, 'acme')).toBe('/login?sso_error=domain_not_allowed');
    expect(await browser.me()).toBeNull();
    expect(
      await db.selectFrom('users').select('id').where('email', '=', 'someone@other.test').execute(),
    ).toEqual([]);
  });

  it('links an existing account by verified email, and keeps the link when the email changes', async () => {
    const userId = await createUser('linked@corp.test', 'linked-password');
    fake.signIn({ sub: 'link-1', email: 'Linked@corp.test', emailVerified: true });
    const browser = new Browser();
    expect(await browser.signIn(fake, 'acme')).toBe('/');
    expect((await browser.me())?.id).toBe(userId);
    const identity = await db
      .selectFrom('sso_identities')
      .select(['user_id', 'email'])
      .where('subject', '=', 'link-1')
      .executeTakeFirstOrThrow();
    expect(identity).toEqual({ user_id: userId, email: 'linked@corp.test' });

    fake.signIn({ sub: 'link-1', email: 'renamed@corp.test', emailVerified: true });
    const later = new Browser();
    await later.signIn(fake, 'acme');
    expect((await later.me())?.id).toBe(userId);
    expect(
      (
        await db
          .selectFrom('sso_identities')
          .select('email')
          .where('subject', '=', 'link-1')
          .executeTakeFirstOrThrow()
      ).email,
    ).toBe('renamed@corp.test');
    // The password still works: password login stays on for this provider.
    expect((await passwordLogin('linked@corp.test', 'linked-password')).status).toBe(200);

    // Another identity of the same provider with that email is refused.
    fake.signIn({ sub: 'link-2', email: 'linked@corp.test', emailVerified: true });
    expect(await new Browser().signIn(fake, 'acme')).toBe('/login?sso_error=identity_conflict');
  });

  it('links the admin and keeps it an admin', async () => {
    fake.signIn({ sub: 'admin-sub', email: ADMIN_EMAIL, emailVerified: true });
    const browser = new Browser();
    await browser.signIn(fake, 'acme');
    expect(await browser.me()).toMatchObject({ email: ADMIN_EMAIL, admin: true });
  });

  it('refuses an unverified or missing email', async () => {
    fake.signIn({ sub: 'unverified', email: 'unverified@acme.test', emailVerified: false });
    expect(await new Browser().signIn(fake, 'acme')).toBe('/login?sso_error=email_unverified');
    fake.signIn({ sub: 'no-claim', email: 'noclaim@acme.test' });
    expect(await new Browser().signIn(fake, 'acme')).toBe('/login?sso_error=email_unverified');
    fake.signIn({ sub: 'no-email' });
    expect(await new Browser().signIn(fake, 'acme')).toBe('/login?sso_error=email_missing');
    expect(
      await db.selectFrom('users').select('id').where('email', 'like', '%unverified%').execute(),
    ).toEqual([]);
  });

  it('reads the email from userinfo when the ID token leaves it out', async () => {
    fake.signIn({ sub: 'userinfo-1', email: 'from-userinfo@acme.test', emailVerified: true });
    fake.nextIdToken = { omitEmail: true };
    const before = fake.requests.userinfo;
    const browser = new Browser();
    expect(await browser.signIn(fake, 'acme')).toBe('/');
    expect(fake.requests.userinfo).toBe(before + 1);
    expect((await browser.me())?.email).toBe('from-userinfo@acme.test');
  });

  it('accepts the email domain owner claim of Microsoft Entra ID (xms_edov)', async () => {
    fake.signIn({ sub: 'entra-1', email: 'entra@acme.test', extraClaims: { xms_edov: true } });
    const browser = new Browser();
    expect(await browser.signIn(fake, 'acme')).toBe('/');
    expect((await browser.me())?.email).toBe('entra@acme.test');
  });

  it('opens the path the sign-in was started for, and refuses another site', async () => {
    fake.signIn({ sub: 'jit-1', email: 'new.user@acme.test', emailVerified: true });
    const browser = new Browser();
    expect(await browser.signIn(fake, 'acme', { body: { redirect: '/projects?tab=1' } })).toBe(
      '/projects?tab=1',
    );
    for (const redirect of ['//evil.example.com', 'https://evil.example.com', '/\\evil']) {
      const response = await browser.request('POST', ssoStartPath('acme'), { redirect });
      expect(response.status, redirect).toBe(400);
    }
  });

  it('sets the session cookie like a password login', async () => {
    fake.signIn({ sub: 'jit-1', email: 'new.user@acme.test', emailVerified: true });
    const browser = new Browser();
    const authorizationUrl = await browser.start('acme');
    const response = await browser.request('GET', fake.authorize(authorizationUrl));
    expect(response.status).toBe(303);
    const cookie = response.headers.getSetCookie().find((line) => line.startsWith('orch_sid='));
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/SameSite=Lax/i);
    expect(cookie).toMatch(/Path=\//);
    expect(response.headers.get('cache-control')).toBe('no-store');
  });
});

describe('ID token validation', () => {
  /**
   * Signs in with the next ID token tweaked.
   *
   * @param tweaks - The tweaks.
   * @returns Where the server sends the browser.
   */
  async function signInWith(tweaks: FakeOidcProvider['nextIdToken']): Promise<string> {
    fake.signIn({ sub: 'jit-1', email: 'new.user@acme.test', emailVerified: true });
    fake.nextIdToken = tweaks;
    const browser = new Browser();
    const location = await browser.signIn(fake, 'acme');
    if (location !== '/') expect(await browser.me()).toBeNull();
    return location;
  }

  it('refuses a token for another audience', async () => {
    expect(await signInWith({ aud: 'someone-else' })).toBe('/login?sso_error=token_invalid');
    expect(await signInWith({ aud: ['client-acme', 'someone-else'] })).toBe(
      '/login?sso_error=token_invalid',
    );
    expect(await signInWith({ azp: 'someone-else' })).toBe('/login?sso_error=token_invalid');
    // Several audiences are fine with an azp naming this client.
    expect(await signInWith({ aud: ['client-acme', 'api'], azp: 'client-acme' })).toBe('/');
  });

  it('refuses an expired token, but tolerates a minute of clock skew', async () => {
    expect(await signInWith({ expiresIn: -120 })).toBe('/login?sso_error=token_invalid');
    expect(await signInWith({ expiresIn: -10 })).toBe('/');
  });

  it('refuses a token of another issuer', async () => {
    expect(await signInWith({ iss: 'https://elsewhere.example.com' })).toBe(
      '/login?sso_error=token_invalid',
    );
  });

  it('refuses a bad signature', async () => {
    expect(await signInWith({ rogueKey: true })).toBe('/login?sso_error=token_invalid');
  });

  it('refuses a token without an issue time', async () => {
    expect(await signInWith({ claims: { iat: undefined } })).toBe('/login?sso_error=token_invalid');
  });

  it('refuses the nonce of another sign-in, and a replayed callback', async () => {
    fake.signIn({ sub: 'jit-1', email: 'new.user@acme.test', emailVerified: true });
    const browser = new Browser();
    const authorizationUrl = await browser.start('acme');
    const callbackUrl = fake.authorize(authorizationUrl);
    expect((await browser.callback(callbackUrl)).location).toBe('/');
    const usedNonce = fake.nonces.at(-1);

    // The same callback again: the state is single-use.
    expect((await browser.callback(callbackUrl)).location).toBe('/login?sso_error=state_used');
    // A token carrying the earlier sign-in's nonce.
    expect(await signInWith({ nonce: usedNonce })).toBe('/login?sso_error=token_invalid');
  });

  it('follows a key rotation of the provider', async () => {
    // Warm the cache with the current keys.
    expect(await signInWith(null)).toBe('/');
    fake.rotateKey();
    const before = fake.requests.jwks;
    expect(await signInWith(null)).toBe('/');
    // One fetch of the new key set, then the cache serves it.
    expect(fake.requests.jwks).toBe(before + 1);
    expect(await signInWith(null)).toBe('/');
    expect(fake.requests.jwks).toBe(before + 1);
    // A provider that dropped the old key and signs with a new one still works.
    fake.rotateKey({ keepOld: false });
    expect(await signInWith(null)).toBe('/');
  });
});

describe('the sign-in flow', () => {
  it('completes only in the browser that started it (login CSRF)', async () => {
    fake.signIn({ sub: 'jit-1', email: 'new.user@acme.test', emailVerified: true });
    const victim = new Browser();
    const attacker = new Browser();
    const authorizationUrl = await attacker.start('acme');
    expect(attacker.has('orch_sso')).toBe(true);
    const callbackUrl = fake.authorize(authorizationUrl);
    expect((await victim.callback(callbackUrl)).location).toBe('/login?sso_error=state_invalid');
    expect(await victim.me()).toBeNull();
    // Left for the browser that started it.
    expect((await attacker.callback(callbackUrl)).location).toBe('/');
  });

  it('refuses an unknown, expired or foreign state', async () => {
    fake.signIn({ sub: 'jit-1', email: 'new.user@acme.test', emailVerified: true });
    const browser = new Browser();
    const callback = (query: string) =>
      browser.callback(`${server.url}${ssoCallbackPath('acme')}?${query}`);
    expect((await callback('code=x')).location).toBe('/login?sso_error=state_invalid');
    expect((await callback(`code=x&state=${'a'.repeat(43)}`)).location).toBe(
      '/login?sso_error=state_invalid',
    );

    const authorizationUrl = await browser.start('acme');
    await db
      .updateTable('sso_flows')
      .set({ expires_at: new Date(Date.now() - 1000) })
      .where('used_at', 'is', null)
      .execute();
    expect((await browser.callback(fake.authorize(authorizationUrl))).location).toBe(
      '/login?sso_error=state_expired',
    );
    // A state of this provider presented on another provider's callback.
    expect(
      (await browser.callback(`${server.url}${ssoCallbackPath('nobody')}?state=x`)).location,
    ).toBe('/login?sso_error=provider_removed');
  });

  it('reports a refusal at the provider', async () => {
    fake.signIn({ sub: 'jit-1', email: 'new.user@acme.test', emailVerified: true });
    expect(await new Browser().signIn(fake, 'acme', { error: 'access_denied' })).toBe(
      '/login?sso_error=denied',
    );
    expect(await new Browser().signIn(fake, 'acme', { error: 'temporarily_unavailable' })).toBe(
      '/login?sso_error=provider_error',
    );
  });

  it('checks the issuer the callback names (RFC 9207)', async () => {
    fake.signIn({ sub: 'jit-1', email: 'new.user@acme.test', emailVerified: true });
    const browser = new Browser();
    const url = new URL(fake.authorize(await browser.start('acme')));
    url.searchParams.set('iss', 'https://evil.example.com');
    expect((await browser.callback(url.href)).location).toBe('/login?sso_error=token_invalid');
  });

  it('refuses a code exchanged with a wrong PKCE verifier or a stale client secret', async () => {
    fake.signIn({ sub: 'jit-1', email: 'new.user@acme.test', emailVerified: true });
    const client = fake.clients.get('client-acme');
    if (client === undefined) throw new Error('no client');
    const provider = (await admin.json<SsoProvider[]>('GET', '/api/sso/providers')).find(
      (entry) => entry.slug === 'acme',
    );
    if (provider === undefined) throw new Error('no provider');
    const secret = client.clientSecret;
    // The provider's secret was renewed there, not here yet.
    client.clientSecret = 'fake-client-secret-renewed';
    expect(await new Browser().signIn(fake, 'acme')).toBe('/login?sso_error=token_invalid');
    await admin.json('PATCH', `/api/sso/providers/${provider.id}`, {
      clientSecret: 'fake-client-secret-renewed',
    });
    expect(await new Browser().signIn(fake, 'acme')).toBe('/');
    client.clientSecret = secret;
    await admin.json('PATCH', `/api/sso/providers/${provider.id}`, { clientSecret: secret });

    // A verifier that does not match the challenge (the fake checks S256).
    const browser = new Browser();
    const authorizationUrl = new URL(await browser.start('acme'));
    authorizationUrl.searchParams.set('code_challenge', 'A'.repeat(43));
    expect((await browser.callback(fake.authorize(authorizationUrl.href))).location).toBe(
      '/login?sso_error=token_invalid',
    );
  });

  it('works with client_secret_post and an issuer with a path', async () => {
    const keycloak = await FakeOidcProvider.start({ path: '/realms/acme' });
    try {
      keycloak.discoveryOverrides = {
        token_endpoint_auth_methods_supported: ['client_secret_post'],
        authorization_response_iss_parameter_supported: true,
      };
      const created = await addProvider(keycloak, 'keycloak');
      keycloak.signIn({ sub: 'kc-1', email: 'kc@acme.test', emailVerified: true });
      const browser = new Browser();
      expect(await browser.signIn(keycloak, 'keycloak')).toBe('/');
      expect((await browser.me())?.email).toBe('kc@acme.test');

      // The provider announces `iss` in callbacks: one without it is refused.
      const other = new Browser();
      const url = new URL(keycloak.authorize(await other.start('keycloak')));
      url.searchParams.delete('iss');
      expect((await other.callback(url.href)).location).toBe('/login?sso_error=token_invalid');
      await admin.json('DELETE', `/api/sso/providers/${created.id}`, undefined, [204]);
    } finally {
      await keycloak.stop();
    }
  });

  it('throttles the sign-ins one address starts', async () => {
    const browser = new Browser();
    let status = 200;
    let retryAfter: string | null = null;
    for (let attempt = 0; attempt < 11 && status === 200; attempt++) {
      const response = await browser.request('POST', ssoStartPath('acme'), {});
      status = response.status;
      retryAfter = response.headers.get('retry-after');
      await response.text();
    }
    expect(status).toBe(429);
    expect(retryAfter).toBe('60');
  });

  it('answers 404 for an unknown provider', async () => {
    const response = await new Browser().request('POST', ssoStartPath('nobody'), {});
    expect(response.status).toBe(404);
  });
});

describe('password login with a provider', () => {
  it('turns password login off for linked accounts and allowed domains, never for the admin', async () => {
    const strict = await FakeOidcProvider.start();
    try {
      const created = await addProvider(strict, 'strict', {
        displayName: 'Strict IdP',
        allowedDomains: ['strict.test'],
      });
      const linkedId = await createUser('pat@elsewhere.test', 'pat-password');
      await createUser('dana@strict.test', 'dana-password');
      strict.signIn({ sub: 'pat', email: 'pat@elsewhere.test', emailVerified: true });
      expect(await new Browser().signIn(strict, 'strict')).toBe('/');
      strict.signIn({ sub: 'admin', email: ADMIN_EMAIL, emailVerified: true });
      expect(await new Browser().signIn(strict, 'strict')).toBe('/');

      expect((await passwordLogin('pat@elsewhere.test', 'pat-password')).status).toBe(200);
      await admin.json('PATCH', `/api/sso/providers/${created.id}`, { passwordLogin: false });

      const refused = await passwordLogin('pat@elsewhere.test', 'pat-password');
      expect(refused.status).toBe(403);
      expect(await refused.json()).toMatchObject({
        code: 'sso_required',
        message: 'Password login is off for this account: sign in with Strict IdP.',
      });
      expect((await passwordLogin('dana@strict.test', 'dana-password')).status).toBe(403);
      // A wrong password still reads as a wrong password: nothing is revealed.
      expect((await passwordLogin('pat@elsewhere.test', 'wrong-password')).status).toBe(401);
      // The admin keeps password login, so a broken provider never locks the instance out.
      expect((await passwordLogin(ADMIN_EMAIL, ADMIN_PASSWORD)).status).toBe(200);
      // Single sign-on still works for the account.
      strict.signIn({ sub: 'pat', email: 'pat@elsewhere.test', emailVerified: true });
      const browser = new Browser();
      await browser.signIn(strict, 'strict');
      expect((await browser.me())?.id).toBe(linkedId);

      // Removing the provider removes its links and gives password login back.
      const started = new Browser();
      const authorizationUrl = await started.start('strict');
      await admin.json('DELETE', `/api/sso/providers/${created.id}`, undefined, [204]);
      expect(
        await db
          .selectFrom('sso_identities')
          .select('subject')
          .where('provider_id', '=', created.id)
          .execute(),
      ).toEqual([]);
      expect((await passwordLogin('pat@elsewhere.test', 'pat-password')).status).toBe(200);
      expect((await started.callback(strict.authorize(authorizationUrl))).location).toBe(
        '/login?sso_error=provider_removed',
      );
      const options = (await (
        await new Browser().request('GET', '/api/auth/sso')
      ).json()) as SsoLoginOptions;
      expect(options.providers.map((provider) => provider.slug)).not.toContain('strict');
    } finally {
      await strict.stop();
    }
  });
});

describe('sign-ins and the rest of the server', () => {
  it('keeps PKCE verifiers out of the shared redactor', async () => {
    // A verifier only ever leaves the server in the token request's body; it
    // is in no log, event or error, so registering one per sign-in would only
    // grow the registry every log line and stored event is checked against.
    const permanent = vi.spyOn(secrets, 'add');
    const expiring = vi.spyOn(secrets, 'addExpiring');
    try {
      fake.signIn({ sub: 'jit-1', email: 'new.user@acme.test', emailVerified: true });
      expect(await new Browser().signIn(fake, 'acme')).toBe('/');
      const verifier = fake.lastCodeVerifier;
      expect(verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(permanent.mock.calls.some(([value]) => value === verifier)).toBe(false);
      expect(expiring.mock.calls.some(([value]) => value === verifier)).toBe(false);
    } finally {
      permanent.mockRestore();
      expiring.mockRestore();
    }
  });

  it('opens no session when the provider is removed during the sign-in', async () => {
    const shortLived = await FakeOidcProvider.start();
    try {
      const created = await addProvider(shortLived, 'short-lived');
      shortLived.signIn({ sub: 'short-1', email: 'new.user@acme.test', emailVerified: true });
      const browser = new Browser();
      const authorizationUrl = await browser.start('short-lived');
      // The admin removes it while the server exchanges the code.
      shortLived.beforeToken = async () => {
        await db.deleteFrom('sso_providers').where('id', '=', created.id).execute();
      };
      expect((await browser.callback(shortLived.authorize(authorizationUrl))).location).toBe(
        '/login?sso_error=provider_removed',
      );
      expect(await browser.me()).toBeNull();
    } finally {
      await shortLived.stop();
    }
  });

  it('applies the allowed domains as they are when the account would be created', async () => {
    const shrinking = await FakeOidcProvider.start();
    try {
      const created = await addProvider(shrinking, 'shrinking', { allowedDomains: ['acme.test'] });
      shrinking.signIn({ sub: 'shrink-1', email: 'late.joiner@acme.test', emailVerified: true });
      const browser = new Browser();
      const authorizationUrl = await browser.start('shrinking');
      // The admin removes the domain while the server exchanges the code.
      shrinking.beforeToken = async () => {
        await admin.json('PATCH', `/api/sso/providers/${created.id}`, { allowedDomains: [] });
      };
      expect((await browser.callback(shrinking.authorize(authorizationUrl))).location).toBe(
        '/login?sso_error=domain_not_allowed',
      );
      expect(await browser.me()).toBeNull();
      expect(
        await db
          .selectFrom('users')
          .select('id')
          .where('email', '=', 'late.joiner@acme.test')
          .execute(),
      ).toEqual([]);
      await admin.json('DELETE', `/api/sso/providers/${created.id}`, undefined, [204]);
    } finally {
      await shrinking.stop();
    }
  });
});

describe('email authority', () => {
  it('under Google’s rules, links and creates accounts only for addresses Google is authoritative for', async () => {
    const google = await FakeOidcProvider.start();
    try {
      const created = await addProvider(google, 'google-rules', { allowedDomains: ['acme.test'] });
      // The fake's issuer is not Google's: apply the rule its discovery would have set.
      await db
        .updateTable('sso_providers')
        .set({ email_authority: 'google' })
        .where('id', '=', created.id)
        .execute();
      const ownerId = await createUser('owner@thirdparty.test', 'owner-password');

      // A third-party address Google verified once: its mailbox may have changed hands.
      google.signIn({ sub: 'g-third', email: 'owner@thirdparty.test', emailVerified: true });
      expect(await new Browser().signIn(google, 'google-rules')).toBe(
        '/login?sso_error=email_not_authoritative',
      );
      // Nor does it create an account on an allowed domain.
      google.signIn({ sub: 'g-new', email: 'new.google@acme.test', emailVerified: true });
      expect(await new Browser().signIn(google, 'google-rules')).toBe(
        '/login?sso_error=email_not_authoritative',
      );
      expect(
        await db
          .selectFrom('sso_identities')
          .select('subject')
          .where('provider_id', '=', created.id)
          .execute(),
      ).toEqual([]);
      expect(
        await db
          .selectFrom('users')
          .select('id')
          .where('email', '=', 'new.google@acme.test')
          .execute(),
      ).toEqual([]);

      // A Google Workspace account (hd) is authoritative.
      google.signIn({
        sub: 'g-workspace',
        email: 'ws@acme.test',
        emailVerified: true,
        extraClaims: { hd: 'acme.test' },
      });
      const workspace = new Browser();
      expect(await workspace.signIn(google, 'google-rules')).toBe('/');
      const workspaceId = (await workspace.me())?.id;
      expect(workspaceId).toBeDefined();

      // A Gmail address is authoritative: it links the existing account.
      const gmailId = await createUser('someone@gmail.com', 'gmail-password');
      google.signIn({ sub: 'g-gmail', email: 'someone@gmail.com', emailVerified: true });
      const gmail = new Browser();
      expect(await gmail.signIn(google, 'google-rules')).toBe('/');
      expect((await gmail.me())?.id).toBe(gmailId);

      // An identity already linked keeps its account, whatever its address is now.
      google.signIn({ sub: 'g-workspace', email: 'moved@thirdparty.test', emailVerified: true });
      const moved = new Browser();
      expect(await moved.signIn(google, 'google-rules')).toBe('/');
      expect((await moved.me())?.id).toBe(workspaceId);
      expect((await new Browser().me())?.id).not.toBe(ownerId);
      await admin.json('DELETE', `/api/sso/providers/${created.id}`, undefined, [204]);
    } finally {
      await google.stop();
    }
  });
});

describe('server restarts', () => {
  it('seals the client secrets again with a new key, and refuses providers without a key', async () => {
    const config = testConfig(database.url, {
      ...OVERRIDES,
      ORCH_ENVIRONMENT_KEY: NEXT_KEY,
      ORCH_ENVIRONMENT_PREVIOUS_KEYS: KEY,
    });
    const before = await db
      .selectFrom('sso_providers')
      .select('client_secret_key_id')
      .where('slug', '=', 'acme')
      .executeTakeFirstOrThrow();
    await server.close();
    server = await startTestServer(config, new StubSandboxProvider());
    db = server.app.get<Db>(DATABASE);
    const after = await db
      .selectFrom('sso_providers')
      .select('client_secret_key_id')
      .where('slug', '=', 'acme')
      .executeTakeFirstOrThrow();
    expect(after.client_secret_key_id).not.toBe(before.client_secret_key_id);
    // The redirect URIs registered at the fake name the first server's port.
    const client = fake.clients.get('client-acme');
    if (client === undefined) throw new Error('no client');
    client.redirectUris.push(`${server.url}${ssoCallbackPath('acme')}`);
    fake.signIn({ sub: 'jit-1', email: 'new.user@acme.test', emailVerified: true });
    expect(await new Browser().signIn(fake, 'acme')).toBe('/');

    await server.close();
    server = await startTestServer(
      testConfig(database.url, { ORCH_TRUSTED_PROXIES: '127.0.0.1' }),
      new StubSandboxProvider(),
    );
    db = server.app.get<Db>(DATABASE);
    admin = new ApiClient(server.url);
    await admin.login();
    expect(await admin.json('GET', '/api/sso/options')).toMatchObject({
      encryptionAvailable: false,
    });
    const refused = await admin.request('POST', '/api/sso/providers', {
      slug: 'nokey',
      displayName: 'No key',
      issuer: fake.issuer,
      clientId: 'c',
      clientSecret: 's',
    });
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as { code: string }).code).toBe('encryption_key_missing');
    expect((await new Browser().request('POST', ssoStartPath('acme'), {})).status).toBe(409);
  });
});
