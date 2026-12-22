import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  artifactBlobKey,
  artifactContentDisposition,
  artifactPublicationsPath,
  ArtifactPublicationListSchema,
  ArtifactPublicationSchema,
  ArtifactPublicationSecretSchema,
  PUBLISHED_ARTIFACT_CONTENT_PATH,
  PUBLISHED_ARTIFACT_PATH,
  PUBLISHED_ARTIFACT_VIEW_PATH,
  type Me,
  organizationPublicLinksPath,
  type OrganizationRole,
} from '@app/protocol';
import { sql } from 'kysely';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { pruneExpiredAuthAttempts } from '../src/auth/login-attempts.js';
import { hashPassword } from '../src/auth/password.js';
import { BLOB_STORE, type BlobStore } from '../src/blob/blob-store.js';
import { apiError } from '../src/common/api-error.js';
import { JsonLogger } from '../src/common/logger.js';
import { OrganizationAccess } from '../src/organizations/organization-access.js';
import { PreviewOrigin } from '../src/preview/preview-origin.js';
import { ApiClient } from './harness.js';
import {
  createProject,
  createSession,
  startSettingsServer,
  stopSettingsServer,
} from './settings-harness.js';

const logs: unknown[] = [];
class RecordingLogger extends JsonLogger {
  override child(): JsonLogger {
    return this;
  }
  override log(...values: unknown[]): void {
    logs.push(values);
  }
  override info(...values: unknown[]): void {
    logs.push(values);
  }
  override warn(...values: unknown[]): void {
    logs.push(values);
  }
  override error(...values: unknown[]): void {
    logs.push(values);
  }
  override debug(...values: unknown[]): void {
    logs.push(values);
  }
}

let test: Awaited<ReturnType<typeof startSettingsServer>>;
let organizationId: string;
let webDist: string | undefined;
beforeAll(async () => {
  webDist = await mkdtemp(join(tmpdir(), 'orch-publication-web-'));
  await writeFile(join(webDist, 'index.html'), '<!doctype html><title>Viewer test app</title>');

  test = await startSettingsServer(
    { ORCH_TRUSTED_PROXIES: '127.0.0.1', ORCH_WEB_DIST: webDist },
    { logger: new RecordingLogger() },
  );
  const owner = await test.api.json<Me>('GET', '/api/auth/me');
  organizationId = owner.currentOrganization!.id;
});
afterAll(async () => {
  try {
    await stopSettingsServer(test);
  } finally {
    if (webDist !== undefined) await rm(webDist, { recursive: true, force: true });
  }
});
beforeEach(async () => {
  await test.db.deleteFrom('login_attempts').execute();
});

async function account(role: OrganizationRole, name: string, org = organizationId) {
  const id = randomUUID();
  const email = `${id}@example.test`;
  const password = 'sample publication password';
  await test.db
    .insertInto('users')
    .values({
      id,
      email,
      password_hash: await hashPassword(password),
      current_organization_id: org,
      display_name: name,
    })
    .execute();
  await test.db
    .insertInto('organization_members')
    .values({ organization_id: org, user_id: id, role })
    .onConflict((conflict) =>
      conflict.columns(['organization_id', 'user_id']).doUpdateSet({ role }),
    )
    .execute();
  const api = new ApiClient(test.server.url);
  expect((await api.login(email, password)).status).toBe(200);
  return api;
}

async function artifact(sessionId: string, body: string, minute: number, name = 'report.html') {
  const id = randomUUID();
  const bytes = Buffer.from(body);
  await test.db
    .insertInto('artifacts')
    .values({
      id,
      name,
      session_id: sessionId,
      request_id: randomUUID(),
      media_type: 'text/html',
      size: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      created_at: new Date(Date.UTC(2026, 6, 14, 8, minute)),
    })
    .execute();
  await test.server.app.get<BlobStore>(BLOB_STORE).put(artifactBlobKey(sessionId, id), bytes);
  return id;
}

function readPublic(api: ApiClient, token: string, content = false, clientIp?: string) {
  return api.request(
    'GET',
    content ? PUBLISHED_ARTIFACT_CONTENT_PATH : PUBLISHED_ARTIFACT_PATH,
    undefined,
    {
      authorization: `Bearer ${token}`,
      ...(clientIp === undefined ? {} : { 'x-real-ip': clientIp, 'x-forwarded-for': clientIp }),
    },
  );
}

it('allows Blob media only on the exact publication viewer document route', async () => {
  const anonymous = new ApiClient(test.server.url);
  const frames = test.server.app.get(PreviewOrigin).frameSource;
  const baseline = [
    "default-src 'self'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "object-src 'none'",
    "worker-src 'self'",
  ].join('; ');
  const viewer = await anonymous.request('GET', PUBLISHED_ARTIFACT_VIEW_PATH);
  expect(viewer.status).toBe(200);
  expect(await viewer.text()).toContain('Viewer test app');
  expect(viewer.headers.get('content-security-policy')).toBe(
    `${baseline}; img-src 'self' blob:; media-src 'self' blob:; frame-src 'self' ${frames} blob:`,
  );

  for (const appRoute of ['/', '/login', `${PUBLISHED_ARTIFACT_VIEW_PATH}-other`]) {
    const response = await anonymous.request('GET', appRoute);
    expect(response.status).toBe(200);
    // The application's pages: images of provider documents from GitHub's
    // image hosts and map tiles, and still no Blob.
    expect(response.headers.get('content-security-policy')).toBe(
      `${baseline}; img-src 'self' https://camo.githubusercontent.com ` +
        'https://private-user-images.githubusercontent.com ' +
        'https://user-images.githubusercontent.com https://github.com/user-attachments/ ' +
        'https://github-production-user-asset-6210df.s3.amazonaws.com ' +
        `https://tile.openstreetmap.org; frame-src 'self' ${frames}`,
    );
    await response.body?.cancel();
  }
});

it('publishes versioned bytes, enforces audience and policy, rotates and revokes without disclosing credentials', async () => {
  const publisher = await account('member', 'Publisher');
  const viewer = await account('viewer', 'Organization reader');
  const admin = await account('admin', 'Organization administrator');
  // The installed product has one organization. In this disposable database,
  // keep a second membership to exercise the viewer boundary directly.
  await test.db.schema
    .alterTable('organizations')
    .dropConstraint('organizations_singleton')
    .execute();
  const otherOrg = randomUUID();
  await test.db
    .insertInto('organizations')
    .values({ id: otherOrg, name: 'Outside scope', slug: 'outside-scope', is_default: false })
    .execute();
  const outsider = await account('member', 'Outside reader', otherOrg);
  const anonymous = new ApiClient(test.server.url);
  const project = await createProject(test.api, { visibility: 'public' });
  const session = await createSession(test.api, { projectId: project.id, driver: 'fake' });
  const body = '<p>First version</p>';
  const artifactId = await artifact(session.id, body, 1);
  const nextId = await artifact(session.id, '<p>New version</p>', 2);
  const unrelated = await artifact(session.id, '<p>Other file</p>', 3, 'other.html');
  const path = artifactPublicationsPath(session.id);
  const request = { artifactId, audience: 'anyone' };
  expect((await viewer.request('POST', path, request)).status).toBe(403);
  expect((await outsider.request('POST', path, request)).status).toBe(404);

  const created = ArtifactPublicationSecretSchema.parse(
    await publisher.json('POST', path, request),
  );
  const publicationPath = artifactPublicationsPath(session.id, created.publication.id);
  const invalid = await readPublic(anonymous, 'A'.repeat(43));
  expect(invalid.status).toBe(404);
  const absent: unknown = await invalid.json();
  const metadata = await readPublic(anonymous, created.token);
  expect(metadata.status).toBe(200);
  expect(await metadata.json()).toEqual({
    name: 'report.html',
    mediaType: 'text/html',
    size: Buffer.byteLength(body),
    version: 1,
    publishedAt: created.publication.publishedAt,
    publisherName: 'Publisher',
  });
  const content = await readPublic(anonymous, created.token, true);
  expect(content.status).toBe(200);
  for (const [header, value] of Object.entries({
    'content-disposition': artifactContentDisposition('report.html'),
    'x-content-type-options': 'nosniff',
    'content-security-policy': 'sandbox',
    'referrer-policy': 'no-referrer',
    'x-robots-tag': 'noindex',
    'cache-control': 'no-store',
  }))
    expect(content.headers.get(header)).toBe(value);
  expect(await content.text()).toBe(body);

  const listPayload: unknown = await publisher.json('GET', path);
  expect(JSON.stringify(listPayload).includes(created.token)).toBe(false);
  const listed = ArtifactPublicationListSchema.parse(listPayload).publications[0];
  expect(listed).toMatchObject({ views: 1, newerArtifactId: nextId });
  expect(typeof listed?.lastViewedAt).toBe('string');
  expect((await viewer.request('GET', path)).status).toBe(403);
  expect(
    (await publisher.request('PATCH', publicationPath, { artifactId: unrelated })).status,
  ).toBe(400);
  const updated = ArtifactPublicationSchema.parse(
    await publisher.json('PATCH', publicationPath, { artifactId: nextId }),
  );
  expect(updated).toMatchObject({ version: 2, artifactId: nextId });
  expect(await (await readPublic(anonymous, created.token, true)).text()).toBe(
    '<p>New version</p>',
  );
  expect((await publisher.request('PATCH', publicationPath, { artifactId })).status).toBe(400);

  const policyPath = `/api/organizations/${organizationId}/policies`;
  await test.api.json('PUT', policyPath, { allowAnonymousArtifactLinks: false });
  expect(
    (await admin.request('PUT', policyPath, { allowAnonymousArtifactLinks: true })).status,
  ).toBe(403);
  expect(await admin.json('PUT', policyPath, {})).toMatchObject({
    policy: { allowAnonymousArtifactLinks: false },
  });
  expect((await publisher.request('POST', path, request)).status).toBe(403);
  const blocked = await readPublic(anonymous, created.token, true);
  expect(blocked.status).toBe(404);
  expect(await blocked.json()).toEqual(absent);
  const restricted = ArtifactPublicationSecretSchema.parse(
    await publisher.json('POST', path, {
      artifactId,
      audience: 'organization',
    }),
  );
  const restrictedPath = artifactPublicationsPath(session.id, restricted.publication.id);
  expect((await readPublic(anonymous, restricted.token)).status).toBe(401);
  expect((await readPublic(viewer, restricted.token)).status).toBe(200);
  const foreign = await readPublic(outsider, restricted.token);
  expect(foreign.status).toBe(404);
  expect(await foreign.json()).toEqual(absent);
  expect((await publisher.request('PATCH', restrictedPath, { audience: 'anyone' })).status).toBe(
    403,
  );
  await test.api.json('PUT', policyPath, {});
  expect((await readPublic(anonymous, created.token)).status).toBe(200);
  await test.api.json('PUT', '/api/settings/policy-defaults', {
    allowAnonymousArtifactLinks: false,
  });
  expect((await readPublic(anonymous, created.token)).status).toBe(404);
  expect((await readPublic(viewer, restricted.token)).status).toBe(200);
  await test.api.json('PUT', '/api/settings/policy-defaults', {});

  const rotated = ArtifactPublicationSecretSchema.parse(
    await publisher.json('POST', `${publicationPath}/rotate`),
  );
  expect(rotated.token === created.token).toBe(false);
  const replaced = await readPublic(anonymous, created.token);
  expect(replaced.status).toBe(404);
  expect(await replaced.json()).toEqual(absent);
  expect(await (await readPublic(anonymous, rotated.token, true)).text()).toBe(
    '<p>New version</p>',
  );

  // Organization owners can revoke links they did not publish.
  expect((await test.api.request('DELETE', publicationPath)).status).toBe(204);
  const revoked = await readPublic(anonymous, rotated.token);
  expect(revoked.status).toBe(404);
  expect(await revoked.json()).toEqual(absent);
  await test.db
    .updateTable('artifact_publications')
    .set({ expires_at: '2000-01-01T00:00:00Z' })
    .where('id', '=', restricted.publication.id)
    .execute();
  const expired = await readPublic(viewer, restricted.token);
  expect(expired.status).toBe(404);
  expect(await expired.json()).toEqual(absent);
  const editedExpired = ArtifactPublicationSchema.parse(
    await publisher.json('PATCH', restrictedPath, { audience: 'anyone' }),
  );
  expect(editedExpired.expiresAt).toBe('2000-01-01T00:00:00.000Z');
  const lifecycle = ArtifactPublicationSecretSchema.parse(
    await publisher.json('POST', path, request),
  );
  expect((await test.api.request('DELETE', `/api/artifacts/${artifactId}`)).status).toBe(204);
  const deleted = await readPublic(anonymous, lifecycle.token);
  expect(deleted.status).toBe(404);
  expect(await deleted.json()).toEqual(absent);
  expect(
    await test.db
      .selectFrom('artifact_publications')
      .select('id')
      .where('artifact_id', '=', artifactId)
      .execute(),
  ).toEqual([]);

  const personal = await createSession(test.api, { driver: 'fake' });
  const personalArtifact = await artifact(personal.id, '<p>Personal artifact</p>', 1);
  const personalLink = ArtifactPublicationSecretSchema.parse(
    await test.api.json('POST', artifactPublicationsPath(personal.id), {
      artifactId: personalArtifact,
      audience: 'organization',
    }),
  );
  expect((await readPublic(anonymous, personalLink.token)).status).toBe(401);
  // A personal session belongs to its owner's organization: another
  // organization's signed-in account gets the same 404 as an unknown link.
  expect((await readPublic(viewer, personalLink.token)).status).toBe(200);
  const personalForeign = await readPublic(outsider, personalLink.token);
  expect(personalForeign.status).toBe(404);
  expect(await personalForeign.json()).toEqual(absent);

  const audit = await test.db
    .selectFrom('audit_events')
    .selectAll()
    .where('action', 'in', [
      'artifact.published',
      'artifact.publication_updated',
      'artifact.publication_revoked',
    ])
    .execute();
  expect(audit.map(({ action }) => action)).toEqual(
    expect.arrayContaining([
      'artifact.published',
      'artifact.publication_updated',
      'artifact.publication_revoked',
    ]),
  );
  for (const token of [
    created.token,
    rotated.token,
    restricted.token,
    lifecycle.token,
    personalLink.token,
  ]) {
    expect(JSON.stringify([...audit, ...logs]).includes(token)).toBe(false);
  }
  expect(JSON.stringify(await publisher.json('GET', path)).includes(rotated.token)).toBe(false);
});

it('re-checks artifact download access before a publisher widens, extends or re-issues a link', async () => {
  const publisher = await account('member', 'Widening publisher');
  const project = await createProject(test.api, { visibility: 'public' });
  const session = await createSession(test.api, { projectId: project.id, driver: 'fake' });
  const artifactId = await artifact(session.id, '<p>First</p>', 1);
  const nextId = await artifact(session.id, '<p>Second</p>', 2);
  const inHours = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString();
  const created = ArtifactPublicationSecretSchema.parse(
    await publisher.json('POST', artifactPublicationsPath(session.id), {
      artifactId,
      audience: 'organization',
      expiresAt: inHours(2),
    }),
  );
  const publicationPath = artifactPublicationsPath(session.id, created.publication.id);
  const saved = () =>
    test.db
      .selectFrom('artifact_publications')
      .select(['audience', 'expires_at', 'artifact_id', 'version', 'token_hash'])
      .where('id', '=', created.publication.id)
      .executeTakeFirstOrThrow();
  const before = await saved();

  // Today `session.artifacts.publish` and `.download` share a minimum role, so
  // the route guard alone refuses a demoted publisher. Deny only the byte
  // access to model a publisher who keeps publication rights without it.
  const access = test.server.app.get(OrganizationAccess);
  const original = access.checkSession.bind(access);
  const spy = vi
    .spyOn(access, 'checkSession')
    .mockImplementation(async (user, sessionId, action, ...rest) => {
      if (user.id === created.publication.publisherId && action === 'session.artifacts.download')
        throw apiError(403, 'Download access lost', { code: 'role_required' });
      return original(user, sessionId, action, ...rest);
    });
  try {
    for (const change of [
      { audience: 'anyone' },
      { expiresAt: null },
      { expiresAt: inHours(3) },
      { artifactId: nextId },
      { audience: 'anyone', expiresAt: inHours(1) },
      { audience: 'organization', expiresAt: inHours(3) },
    ]) {
      const response = await publisher.request('PATCH', publicationPath, change);
      expect({ change, status: response.status }).toEqual({ change, status: 403 });
    }
    expect((await publisher.request('POST', `${publicationPath}/rotate`)).status).toBe(403);
    expect(await saved()).toEqual(before);

    // Narrowing, no-op changes and revocation stay available.
    const narrowed = ArtifactPublicationSchema.parse(
      await publisher.json('PATCH', publicationPath, {
        audience: 'organization',
        expiresAt: inHours(1),
      }),
    );
    expect(Date.parse(narrowed.expiresAt!)).toBeLessThan(before.expires_at!.getTime());
    expect(narrowed).toMatchObject({ audience: 'organization', version: 1 });
    expect((await publisher.request('DELETE', publicationPath)).status).toBe(204);
  } finally {
    spy.mockRestore();
  }

  // With byte access, the same publisher can widen and re-issue again.
  const reopened = ArtifactPublicationSecretSchema.parse(
    await publisher.json('POST', artifactPublicationsPath(session.id), {
      artifactId,
      audience: 'organization',
    }),
  );
  const reopenedPath = artifactPublicationsPath(session.id, reopened.publication.id);
  expect(await publisher.json('PATCH', reopenedPath, { audience: 'anyone' })).toMatchObject({
    audience: 'anyone',
  });
  expect((await publisher.request('POST', `${reopenedPath}/rotate`)).status).toBe(200);
});

it('scopes organization links on personal sessions to the organization the session started in', async () => {
  const owner = await account('member', 'Personal owner');
  const viewer = await account('viewer', 'Organization reader');
  const session = await createSession(owner, { driver: 'fake' });
  const artifactId = await artifact(session.id, '<p>Personal</p>', 1);
  const path = artifactPublicationsPath(session.id);
  const link = ArtifactPublicationSecretSchema.parse(
    await owner.json('POST', path, { artifactId, audience: 'organization' }),
  );
  expect((await readPublic(viewer, link.token)).status).toBe(200);
  const open = ArtifactPublicationSecretSchema.parse(
    await owner.json('POST', path, { artifactId, audience: 'anyone' }),
  );

  // A legacy personal session stored no organization: nobody is its
  // organization, so the audience is refused and existing links admit no one.
  await test.db
    .updateTable('sessions')
    .set({ agent_account_organization_id: null })
    .where('id', '=', session.id)
    .execute();
  expect((await readPublic(viewer, link.token)).status).toBe(404);
  const unavailable = {
    statusCode: 400,
    code: 'publication_organization_unavailable',
    message: 'This personal session has no organization: choose another audience',
  };
  const refused = await owner.request('POST', path, { artifactId, audience: 'organization' });
  expect(refused.status).toBe(400);
  expect(await refused.json()).toMatchObject(unavailable);
  const narrowed = await owner.request(
    'PATCH',
    artifactPublicationsPath(session.id, open.publication.id),
    { audience: 'organization' },
  );
  expect(narrowed.status).toBe(400);
  expect(await narrowed.json()).toMatchObject(unavailable);
  expect((await owner.request('POST', path, { artifactId, audience: 'anyone' })).status).toBe(201);
});

it('serves public publication reads without pruning the shared quota table', async () => {
  const project = await createProject(test.api, { visibility: 'public' });
  const session = await createSession(test.api, { projectId: project.id, driver: 'fake' });
  const artifactId = await artifact(session.id, '<p>Quota</p>', 1);
  const link = ArtifactPublicationSecretSchema.parse(
    await test.api.json('POST', artifactPublicationsPath(session.id), {
      artifactId,
      audience: 'anyone',
    }),
  );
  const anonymous = new ApiClient(test.server.url);
  // A prune just ran: the next one is a full interval away.
  await pruneExpiredAuthAttempts(test.db);
  await test.db
    .insertInto('login_attempts')
    .values({ bucket: 'expired-quota-row', attempts: 1, expires_at: new Date(Date.now() - 1_000) })
    .execute();
  const ip = '192.0.2.40';
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const response = await readPublic(anonymous, link.token, attempt % 2 === 1, ip);
    expect(response.status).toBe(200);
    await response.body?.cancel();
  }
  expect((await readPublic(anonymous, link.token, false, ip)).status).toBe(429);
  const expiredRow = () =>
    test.db
      .selectFrom('login_attempts')
      .select('bucket')
      .where('bucket', '=', 'expired-quota-row')
      .execute();
  expect(await expiredRow()).toHaveLength(1);

  // The quota still resets when its window ends, with or without a prune.
  await sql`update login_attempts set expires_at = now() - interval '1 second'`.execute(test.db);
  expect((await readPublic(anonymous, link.token, false, ip)).status).toBe(200);
  expect(await expiredRow()).toHaveLength(1);
  expect(await pruneExpiredAuthAttempts(test.db)).toBeGreaterThan(0);
  expect(await expiredRow()).toEqual([]);
});

it('shares the two publication quotas per viewer behind a trusted proxy', async () => {
  const anonymous = new ApiClient(test.server.url);
  const unknown = 'B'.repeat(43);
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const response = await readPublic(anonymous, unknown, attempt % 2 === 0, '192.0.2.10');
    expect(response.status).toBe(404);
    await response.body?.cancel();
  }
  for (const content of [true, false]) {
    const response = await readPublic(anonymous, unknown, content, '192.0.2.10');
    expect(response.status).toBe(429);
    expect(response.headers.get('retry-after')).toBe('60');
    const otherViewer = await readPublic(anonymous, unknown, content, '192.0.2.11');
    expect(otherViewer.status).toBe(404);
    await otherViewer.body?.cancel();
  }
});

it('ignores forwarded addresses from untrusted peers when charging publication quotas', async () => {
  const untrusted = await startSettingsServer(
    { ORCH_TRUSTED_PROXIES: '192.0.2.1' },
    { logger: new RecordingLogger() },
  );
  try {
    const anonymous = new ApiClient(untrusted.server.url);
    const unknown = 'B'.repeat(43);
    for (let attempt = 0; attempt < 60; attempt += 1) {
      const claimedIp = attempt % 2 === 0 ? '192.0.2.10' : '192.0.2.11';
      const response = await readPublic(anonymous, unknown, attempt % 2 === 0, claimedIp);
      expect(response.status).toBe(404);
      await response.body?.cancel();
    }
    const blocked = await readPublic(anonymous, unknown, false, '192.0.2.12');
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get('retry-after')).toBe('60');
  } finally {
    await stopSettingsServer(untrusted);
  }
});

it('widens many links at once without exhausting the connection pool', async () => {
  const publisher = await account('member', 'Concurrent publisher');
  const project = await createProject(test.api, { visibility: 'public' });
  const session = await createSession(test.api, { projectId: project.id, driver: 'fake' });
  const artifactId = await artifact(session.id, '<p>Concurrent</p>', 1);
  const path = artifactPublicationsPath(session.id);
  // More concurrent widening updates than the server's 10 pooled connections:
  // none may wait for a second connection while holding its publication lock.
  const links = await Promise.all(
    Array.from({ length: 20 }, async () =>
      ArtifactPublicationSecretSchema.parse(
        await publisher.json('POST', path, { artifactId, audience: 'organization' }),
      ),
    ),
  );
  let timer: NodeJS.Timeout | undefined;
  const stalled = new Promise<'stalled'>((resolve) => {
    timer = setTimeout(() => {
      resolve('stalled');
    }, 15_000);
  });
  try {
    const statuses = await Promise.race([
      Promise.all(
        links.map(async ({ publication }) => {
          const response = await publisher.request(
            'PATCH',
            artifactPublicationsPath(session.id, publication.id),
            { audience: 'anyone', expiresAt: null },
          );
          await response.body?.cancel();
          return response.status;
        }),
      ),
      stalled,
    ]);
    expect(statuses).toEqual(links.map(() => 200));
  } finally {
    clearTimeout(timer);
  }
}, 30_000);

it('blocks the public links already shared for everyone while the Data page rule is off, and opens them again once it is on', async () => {
  // What Settings › Data, "Public links", tells the owner (PUT …/policies/public-links).
  const publisher = await account('member', 'Link publisher');
  const member = await account('viewer', 'Signed-in member');
  const anonymous = new ApiClient(test.server.url);
  const project = await createProject(test.api, { visibility: 'public' });
  const session = await createSession(test.api, { projectId: project.id, driver: 'fake' });
  const artifactId = await artifact(session.id, '<p>Shared</p>', 4);
  const path = artifactPublicationsPath(session.id);
  const shared = ArtifactPublicationSecretSchema.parse(
    await publisher.json('POST', path, { artifactId, audience: 'anyone' }),
  );
  const internal = ArtifactPublicationSecretSchema.parse(
    await publisher.json('POST', path, { artifactId, audience: 'organization' }),
  );
  expect((await readPublic(anonymous, shared.token)).status).toBe(200);
  expect((await readPublic(member, shared.token)).status).toBe(200);

  const rule = organizationPublicLinksPath(organizationId);
  await test.api.json('PUT', rule, { allowAnonymousArtifactLinks: false });
  try {
    // Off: the link already shared stops opening, for a visitor and for a
    // signed-in member alike; no new one can be made; member links still open.
    expect((await readPublic(anonymous, shared.token)).status).toBe(404);
    expect((await readPublic(member, shared.token)).status).toBe(404);
    expect((await publisher.request('POST', path, { artifactId, audience: 'anyone' })).status).toBe(
      403,
    );
    expect((await readPublic(member, internal.token)).status).toBe(200);
  } finally {
    await test.api.json('PUT', rule, {});
  }
  // On again: the same link opens again while it is still valid.
  expect((await readPublic(anonymous, shared.token)).status).toBe(200);
  expect((await readPublic(member, shared.token)).status).toBe(200);
});
