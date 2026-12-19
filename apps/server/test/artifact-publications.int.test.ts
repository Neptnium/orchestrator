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
  type OrganizationRole,
} from '@app/protocol';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { hashPassword } from '../src/auth/password.js';
import { BLOB_STORE, type BlobStore } from '../src/blob/blob-store.js';
import { JsonLogger } from '../src/common/logger.js';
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
    expect(response.headers.get('content-security-policy')).toBe(
      `${baseline}; frame-src 'self' ${frames}`,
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
  expect((await readPublic(outsider, personalLink.token)).status).toBe(200);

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
