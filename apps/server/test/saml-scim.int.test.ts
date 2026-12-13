import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import {
  type CreatedPersonalToken,
  type Me,
  type CurrentOrganization,
  type OrganizationMemberList,
  organizationMembersPath,
  type SamlProvider,
  type SessionDetail,
  SAML_AUTH_PATH,
  SAML_PROVIDERS_PATH,
  scimPath,
  scimSettingsPath,
} from '@app/protocol';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { hashToken } from '../src/common/crypto.js';
import { organizationActor } from '../src/organizations/organization-access.js';
import * as outbound from '../src/projects/default-branch.js';
import { SCIM_SCHEMA } from '../src/scim/scim-protocol.js';
import { FakeSamlIdp } from './fake-saml.js';
import { ApiClient, waitFor } from './harness.js';
import {
  attach,
  createProject,
  READY,
  type SettingsTestServer,
  startSettingsServer,
  stopSettingsServer,
} from './settings-harness.js';

const publicOrigin = 'https://app.example.com';
let test: SettingsTestServer;
let cleanup: (() => Promise<void>) | undefined;
let idp: FakeSamlIdp;
let organization: CurrentOrganization;
let provider: SamlProvider;
let address = 0;

beforeAll(async () => {
  idp = new FakeSamlIdp();
  test = await startSettingsServer({
    ORCH_PUBLIC_ORIGIN: publicOrigin,
    ORCH_TRUSTED_PROXIES: '127.0.0.1',
  });
  cleanup = () => stopSettingsServer(test);
  const { currentOrganization } = await test.api.json<Me>('GET', '/api/auth/me');
  if (currentOrganization == null) throw new Error('Missing deployment organization');
  organization = currentOrganization;
  provider = await addProvider('directory', organization.id);
});

afterAll(async () => {
  await cleanup?.();
});

function addProvider(slug: string, organizationId: string | null, metadata = idp.metadata()) {
  return test.api.json<SamlProvider>('POST', SAML_PROVIDERS_PATH, {
    slug,
    organizationId,
    displayName: slug,
    allowedDomains: ['example.com'],
    emailAttribute: 'email',
    metadata: { kind: 'xml', value: metadata },
  });
}

async function start(slug = provider.slug) {
  const started = await fetch(`${test.server.url}${SAML_AUTH_PATH}/${slug}/start`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-real-ip': `192.0.2.${++address}` },
    body: JSON.stringify({ redirect: '/settings/organization' }),
  });
  expect(started.status).toBe(200);
  const cookie = started.headers.getSetCookie()[0] ?? '';
  expect(cookie).toContain('Secure');
  expect(cookie).toContain('SameSite=None');
  const body = (await started.json()) as { authorizationUrl: string };
  return { request: idp.request(body.authorizationUrl), cookie: cookie.split(';')[0] ?? '' };
}

function submit(
  flow: Awaited<ReturnType<typeof start>>,
  body: URLSearchParams,
  cookie = flow.cookie,
) {
  return fetch(`${test.server.url}${new URL(flow.request.callback).pathname}`, {
    method: 'POST',
    redirect: 'manual',
    body,
    headers: {
      cookie,
      origin: 'https://directory.example.com',
      'sec-fetch-site': 'cross-site',
    },
  });
}

async function signIn(email: string, subject: string, slug = provider.slug) {
  const flow = await start(slug);
  const response = await submit(flow, idp.response(flow.request, { email, subject }));
  expect(response.headers.get('location')).toBe(`${publicOrigin}/settings/organization`);
  const cookie = response.headers.getSetCookie()[0]?.split(';')[0];
  expect(cookie).toBeTruthy();
  const api = new ApiClient(test.server.url);
  const headers = { cookie: cookie ?? '' };
  const identity = await api.request('GET', '/api/auth/me', undefined, headers);
  expect(identity.status).toBe(200);
  return { api, headers, me: (await identity.json()) as Me };
}

class ScimClient {
  private readonly path: string;

  constructor(
    organizationId: string,
    private readonly credential: string,
  ) {
    this.path = scimPath(organizationId);
  }

  request(method: string, path: string, body?: unknown) {
    return fetch(`${test.server.url}${this.path}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.credential}`,
        ...(body === undefined ? {} : { 'content-type': 'application/scim+json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  patch(path: string, ...operations: { op: string; path?: string; value?: unknown }[]) {
    return this.request('PATCH', path, { schemas: [SCIM_SCHEMA.patch], Operations: operations });
  }

  async create(path: '/Users' | '/Groups', body: unknown) {
    const response = await this.request('POST', path, body);
    expect(response.status, await response.clone().text()).toBe(201);
    expect(response.headers.get('content-type')).toContain('application/scim+json');
    const created = (await response.json()) as { id: string };
    expect(response.headers.get('location')).toBe(
      `${publicOrigin}${this.path}${path}/${created.id}`,
    );
    return created.id;
  }
}

it('imports metadata by URL and invalidates pending requests after rotation', async () => {
  const signingKey = new FakeSamlIdp();
  const url = 'https://directory.example.com/metadata.xml';
  const fetchMetadata = vi.spyOn(outbound, 'publicHttpsGet');
  try {
    fetchMetadata.mockImplementation(() =>
      Promise.resolve({
        status: 200,
        body: Readable.from([Buffer.from(signingKey.metadata())]),
      }),
    );
    const saved = await test.api.json<SamlProvider>('POST', SAML_PROVIDERS_PATH, {
      slug: 'imported-metadata',
      organizationId: null,
      displayName: 'Imported provider',
      allowedDomains: ['example.com'],
      emailAttribute: 'email',
      metadata: { kind: 'url', value: url },
    });
    expect(fetchMetadata.mock.calls[0]?.[0].href).toBe(url);
    const flow = await start(saved.slug);
    await test.api.json<SamlProvider>('PUT', `${SAML_PROVIDERS_PATH}/${saved.id}/metadata`, {
      metadata: { kind: 'xml', value: idp.metadata() },
    });
    const stale = await submit(flow, signingKey.response(flow.request));
    expect(stale.headers.get('location')).toContain('sso_error=state_invalid');
    const fresh = await signIn('metadata@example.com', 'metadata-user', saved.slug);
    expect(fresh.me.email).toBe('metadata@example.com');
  } finally {
    fetchMetadata.mockRestore();
  }
});

it('links signed NameIDs and provisions scoped and instance SAML accounts into the deployment organization', async () => {
  const first = await signIn('saml-user@example.com', 'directory-user');
  expect(first.me.currentOrganization).toMatchObject({ id: organization.id, role: 'member' });
  const changed = await signIn('changed@example.com', 'directory-user');
  expect(changed.me.id).toBe(first.me.id);
  const second = await start();
  const duplicate = await submit(second, idp.response(second.request, { subject: 'different-id' }));
  expect(duplicate.headers.get('location')).toContain('sso_error=identity_conflict');
  const existing = await test.other.json<Me>('GET', '/api/auth/me');
  expect((await signIn(existing.email, 'existing-directory-user')).me).toMatchObject({
    id: existing.id,
    currentOrganization: { id: organization.id, role: 'member' },
  });
  const admin = await test.api.json<Me>('GET', '/api/auth/me');
  const scoped = await start();
  const refused = await submit(
    scoped,
    idp.response(scoped.request, { subject: 'instance-admin', email: admin.email }),
  );
  expect(refused.headers.get('location')).toContain('sso_error=denied');
  const instanceProvider = await addProvider('instance-saml', null);
  const instance = await signIn(
    'instance-saml@example.com',
    'instance-user',
    instanceProvider.slug,
  );
  expect(instance.me.currentOrganization).toMatchObject({ id: organization.id, role: 'member' });
});

it('rejects wrong signatures, unsigned assertions, expiration, recipient and audience mismatches', async () => {
  const wrongSigner = new FakeSamlIdp();
  for (const [signer, options] of [
    [wrongSigner, {}],
    [idp, { signed: false }],
    [idp, { expiresAt: new Date(Date.now() - 180_000) }],
    [idp, { recipient: 'https://other.example.com/callback' }],
    [idp, { audience: 'https://other.example.com/audience' }],
  ] as const) {
    const flow = await start();
    const refused = await submit(flow, signer.response(flow.request, options));
    expect(refused.headers.get('location')).toContain('sso_error=token_invalid');
    expect(refused.headers.getSetCookie()).toEqual([]);
  }
});

it('binds login to its starting browser and accepts each verified assertion ID only once', async () => {
  const flow = await start();
  const assertionId = `_${randomUUID()}`;
  const form = idp.response(flow.request, {
    assertionId,
    subject: 'replay-subject',
    email: 'replay@example.com',
  });
  const otherBrowser = await submit(flow, form, '');
  expect(otherBrowser.headers.get('location')).toContain('sso_error=state_invalid');
  const simultaneous = await Promise.all([submit(flow, form), submit(flow, form)]);
  expect(simultaneous.filter((result) => result.headers.getSetCookie().length === 1)).toHaveLength(
    1,
  );
  expect(
    simultaneous
      .find((result) => result.headers.getSetCookie().length === 0)
      ?.headers.get('location'),
  ).toContain('sso_error=state_invalid');
  const newFlow = await start();
  const replay = await submit(newFlow, idp.response(newFlow.request, { assertionId }));
  expect(replay.headers.get('location')).toContain('sso_error=state_used');
});

it('allows SCIM email claims only in domains set by the instance admin', async () => {
  const settings = scimSettingsPath(organization.id);
  const owner = await test.other.json<Me>('GET', '/api/auth/me');
  const memberPath = `/api/organizations/${organization.id}/members/${owner.id}`;
  await test.api.json('PATCH', memberPath, { role: 'owner' });
  try {
    const { token } = await test.other.json<{ token: string }>('POST', `${settings}/credential`);
    const directory = new ScimClient(organization.id, token);
    const refused = async (response: Response) => {
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ status: '400', scimType: 'invalidValue' });
    };

    await refused(await directory.request('POST', '/Users', { userName: 'first@example.com' }));
    expect(
      (await test.other.request('PUT', `${settings}/allowed-domains`, ['outside.example'])).status,
    ).toBe(403);
    expect(
      (await test.api.request('PUT', `${settings}/allowed-domains`, ['example.com'])).status,
    ).toBe(204);
    await refused(
      await directory.request('POST', '/Users', { userName: 'executive@outside.example' }),
    );

    const id = await directory.create('/Users', { userName: 'first@example.com' });
    await refused(
      await directory.request('PUT', `/Users/${id}`, { userName: 'executive@outside.example' }),
    );
    await refused(
      await directory.patch(`/Users/${id}`, {
        op: 'replace',
        path: 'emails',
        value: [{ value: 'executive@outside.example', primary: true }],
      }),
    );
    expect(await (await directory.request('GET', `/Users/${id}`)).json()).toMatchObject({
      userName: 'first@example.com',
      emails: [{ value: 'first@example.com' }],
    });

    expect((await test.api.request('PUT', `${settings}/allowed-domains`, [])).status).toBe(204);
    expect(
      (await directory.patch(`/Users/${id}`, { op: 'replace', path: 'active', value: false }))
        .status,
    ).toBe(200);
  } finally {
    await test.api.json('PATCH', memberPath, { role: 'member' });
  }
});

it('provisions and deprovisions an organization directory with revocation, role mapping and audit', async () => {
  const settings = scimSettingsPath(organization.id);
  expect(
    (await test.api.request('PUT', `${settings}/allowed-domains`, ['example.com'])).status,
  ).toBe(204);
  expect((await test.other.request('POST', `${settings}/credential`)).status).toBe(403);
  const { token } = await test.api.json<{ token: string }>('POST', `${settings}/credential`);
  const stored = await test.db
    .selectFrom('scim_settings')
    .select('credential_hash')
    .where('organization_id', '=', organization.id)
    .executeTakeFirstOrThrow();
  expect(stored.credential_hash === hashToken(token)).toBe(true);
  expect((await test.api.request('GET', settings)).headers.get('content-type')).toContain(
    'application/json',
  );
  expect((await (await test.api.request('GET', settings)).text()).includes(token)).toBe(false);
  const directory = new ScimClient(organization.id, token);
  expect((await directory.request('GET', '/ServiceProviderConfig')).status).toBe(200);
  const crossOrg = new ScimClient(randomUUID(), token);
  expect((await crossOrg.request('GET', '/Users')).status).toBe(401);
  expect(
    (await directory.request('POST', '/Users', { userName: 'other@example.com' })).status,
  ).toBe(409);
  expect(
    (
      await test.api.request('PUT', `${settings}/role-mappings`, [
        { displayName: 'Engineers', role: 'member' },
      ])
    ).status,
  ).toBe(204);

  const id = await directory.create('/Users', {
    schemas: [SCIM_SCHEMA.user],
    externalId: 'managed-12',
    userName: 'managed@example.com',
  });
  const group = await directory.create('/Groups', {
    schemas: [SCIM_SCHEMA.group],
    displayName: 'Engineers',
    members: [],
  });
  const filter = new URLSearchParams({
    filter: 'userName eq "managed@example.com"',
    startIndex: '1',
    count: '1',
  });
  expect(
    await (await directory.request('GET', `/Users?${filter.toString()}`)).json(),
  ).toMatchObject({ totalResults: 1, itemsPerPage: 1, Resources: [{ id, active: true }] });
  expect(
    (
      await directory.patch(`/Groups/${group}`, {
        op: 'Add',
        path: 'members',
        value: [{ value: id }],
      })
    ).status,
  ).toBe(200);
  const account = await signIn('managed@example.com', 'managed-subject');
  expect(account.me).toMatchObject({
    id,
    currentOrganization: { id: organization.id, role: 'member' },
  });
  expect(
    (
      await directory.patch(`/Users/${id}`, {
        op: 'Replace',
        value: { displayName: 'Managed account' },
      })
    ).status,
  ).toBe(200);
  const tokenAnswer = await account.api.request(
    'POST',
    '/api/auth/tokens',
    { name: 'SCIM fixture', scopes: ['session.read'], expiresInDays: 1 },
    account.headers,
  );
  expect(tokenAnswer.status).toBe(201);
  const pat = (await tokenAnswer.json()) as CreatedPersonalToken;
  const project = await createProject(test.api, { organizationId: organization.id });
  const sessionAnswer = await account.api.request(
    'POST',
    '/api/sessions',
    { name: 'managed-session', projectId: project.id },
    account.headers,
  );
  expect(sessionAnswer.status).toBe(201);
  const session = (await sessionAnswer.json()) as SessionDetail;
  const sessionId = session.id;
  const { runner } = await attach(test, session);
  await runner.emit(sessionId, 2, [
    ...READY,
    { type: 'turn.started', payload: { turnId: 'running' } },
  ]);
  expect(
    (
      await account.api.request('GET', `/api/sessions/${sessionId}`, undefined, {
        authorization: `Bearer ${pat.token}`,
      })
    ).status,
  ).toBe(200);

  const membership = () =>
    test.db
      .selectFrom('organization_members')
      .select(['organization_id', 'role', 'created_at'])
      .where('user_id', '=', id)
      .executeTakeFirstOrThrow();
  const activeMembership = await membership();
  const listedMember = async () => {
    const members = await test.api.json<OrganizationMemberList>(
      'GET',
      organizationMembersPath(organization.id),
    );
    return members.find((member) => member.userId === id);
  };
  expect(await listedMember()).toMatchObject({ role: activeMembership.role, disabled: false });
  expect(
    (await directory.patch(`/Users/${id}`, { op: 'replace', path: 'active', value: false })).status,
  ).toBe(200);
  expect(
    (await account.api.request('GET', '/api/auth/me', undefined, account.headers)).status,
  ).toBe(401);
  expect(await membership()).toEqual(activeMembership);
  expect(await listedMember()).toMatchObject({ role: activeMembership.role, disabled: true });
  expect(await organizationActor(test.db, organization.id, account.me)).toEqual({
    instanceAdmin: false,
    role: null,
  });
  expect(
    (
      await account.api.request('GET', `/api/sessions/${sessionId}`, undefined, {
        authorization: `Bearer ${pat.token}`,
      })
    ).status,
  ).toBe(401);
  const detach = await runner.nextCommand('session.detach');
  expect(detach.sessionId).toBe(sessionId);
  await runner.emit(sessionId, 5, [
    { type: 'session.detached', payload: { reason: 'stop_requested' } },
  ]);
  await waitFor(async () => {
    const current = await test.api.json<SessionDetail>('GET', `/api/sessions/${sessionId}`);
    return current.status === 'stopped' ? current : undefined;
  }, 'deprovisioned session stopped');
  expect(test.provider.removed).toContainEqual({
    sandboxId: runner.sandboxId,
    removeVolume: false,
  });
  const disabled = await start();
  expect(
    (
      await submit(
        disabled,
        idp.response(disabled.request, {
          subject: 'managed-subject',
          email: 'managed@example.com',
        }),
      )
    ).headers.get('location'),
  ).toContain('sso_error=denied');

  expect(
    (await directory.patch(`/Users/${id}`, { op: 'replace', path: 'active', value: true })).status,
  ).toBe(200);
  expect(await membership()).toEqual(activeMembership);
  expect(await listedMember()).toMatchObject({ role: activeMembership.role, disabled: false });
  expect(
    (await account.api.request('GET', '/api/auth/me', undefined, account.headers)).status,
  ).toBe(401);
  expect(
    (await directory.patch(`/Groups/${group}`, { op: 'remove', path: `members[value eq "${id}"]` }))
      .status,
  ).toBe(200);
  expect(
    (await signIn('managed@example.com', 'managed-subject')).me.currentOrganization?.role,
  ).toBe('viewer');
  expect((await directory.request('DELETE', `/Users/${id}`)).status).toBe(204);
  expect((await directory.request('GET', `/Users/${id}`)).status).toBe(404);
  expect((await directory.request('DELETE', `/Groups/${group}`)).status).toBe(204);

  const rotated = await test.api.json<{ token: string }>('POST', `${settings}/credential`);
  expect((await directory.request('GET', '/Users')).status).toBe(401);
  expect(
    (await new ScimClient(organization.id, rotated.token).request('GET', '/Users')).status,
  ).toBe(200);
  expect((await test.api.request('DELETE', `${settings}/credential`)).status).toBe(204);
  expect(
    (await new ScimClient(organization.id, rotated.token).request('GET', '/Users')).status,
  ).toBe(401);
  await waitFor(async () => {
    const rows = await test.db
      .selectFrom('audit_events')
      .select('action')
      .where('organization_id', '=', organization.id)
      .where('outcome', '=', 'success')
      .execute();
    const actions = rows.map((row) => row.action);
    return [
      'scim.user_deactivate',
      'scim.user_delete',
      'scim.group_update',
      'scim.credential_revoke',
    ].every((action) => actions.includes(action))
      ? true
      : undefined;
  }, 'SCIM audit events');
});
