// @vitest-environment jsdom
import {
  artifactPublicationsPath,
  PUBLISHED_ARTIFACT_CONTENT_PATH,
  PUBLISHED_ARTIFACT_PATH,
  PUBLISHED_ARTIFACT_VIEW_PATH,
} from '@app/protocol';
import { afterEach, expect, it, vi } from 'vitest';
import { field, hasText, renderApp, typeInto, waitFor } from '../../../test/app';
import { button, cleanup, click } from '../../../test/dom';
import { organizationAccount, team } from '../../../test/fixtures/v2/organizations/data';
import { json } from '../../../test/fixtures/v2/responses';
import { publicationFixture, publicationFixtureToken } from './fixtures';
import { publicationNavigation } from './publications-api';

const publicLink = `${PUBLISHED_ARTIFACT_VIEW_PATH}#${publicationFixtureToken}`;
const collection = artifactPublicationsPath(publicationFixture.sessionId);
const publication = artifactPublicationsPath(publicationFixture.sessionId, publicationFixture.id);

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  Reflect.deleteProperty(navigator, 'clipboard');
});

async function openArtifact() {
  click(await waitFor(() => button('Preview triage.md')));
  await waitFor(() => button('Publications'));
}

it('publishes an artifact and only shows the copyable link in the issuance dialog', async () => {
  const writeText = vi.fn((_text: string) => Promise.resolve());
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  const app = await renderApp({ route: '/artifact-catalog' });
  await openArtifact();
  click(button('Publish'));
  click(
    await waitFor(() =>
      document
        .querySelector<HTMLInputElement>('input[name="audience"]')
        ?.form?.querySelector<HTMLButtonElement>('button[type="submit"]'),
    ),
  );
  const link = await waitFor(() => field<HTMLInputElement>('Publication link'));
  expect(link.value.endsWith(publicLink)).toBe(true);
  click(button('Copy link'));
  await waitFor(() => hasText('Link copied.'));
  expect(writeText).toHaveBeenCalledWith(link.value);
  expect(app.requests).toContainEqual({
    method: 'POST',
    path: collection,
    body: { artifactId: publicationFixture.artifactId, audience: 'organization', expiresAt: null },
  });
  click(button('Done'));
  click(button('Publications'));
  await waitFor(() => button('Rotate link'));
  expect(field('Publication link')).toBeNull();
  expect(hasText(publicationFixtureToken)).toBe(false);
});

it('advances, rotates and confirms revocation from the publication list', async () => {
  const app = await renderApp({ route: '/artifact-catalog' });
  await openArtifact();
  click(button('Publications'));
  click(await waitFor(() => button('Publish new version')));
  await waitFor(() =>
    app.requests.some(({ method, path }) => method === 'PATCH' && path === publication),
  );
  expect(app.requests).toContainEqual({
    method: 'PATCH',
    path: publication,
    body: { artifactId: publicationFixture.newerArtifactId },
  });
  click(button('Rotate link'));
  const rotate = await waitFor(() =>
    [...document.querySelectorAll<HTMLButtonElement>('form button')].find(
      (item) => item.textContent === 'Rotate link',
    ),
  );
  click(rotate);
  expect(
    (await waitFor(() => field<HTMLInputElement>('Publication link'))).value.endsWith(
      'B'.repeat(43),
    ),
  ).toBe(true);
  click(button('Done'));
  click(button('Revoke'));
  await waitFor(() => button('Revoke link'));
  expect(app.requests.some(({ method }) => method === 'DELETE')).toBe(false);
  click(button('Revoke link'));
  await waitFor(() =>
    app.requests.some(({ method, path }) => method === 'DELETE' && path === publication),
  );
});

async function openPublicationEditor(expiresAt: string) {
  const app = await renderApp({
    route: '/artifact-catalog',
    respond: ({ method, pathname }) =>
      method === 'GET' && pathname === collection
        ? json(200, {
            publications: [{ ...publicationFixture, expiresAt }],
            canRevokeAny: true,
            allowAnonymous: true,
          })
        : undefined,
  });
  await openArtifact();
  click(button('Publications'));
  click(await waitFor(() => button('Edit')));
  return app;
}

it.each([
  ['an expired link', '2000-07-14T08:18:34.125Z'],
  ['a link with seconds precision', '2099-07-14T08:18:34.125Z'],
])('edits the audience without resending the expiry on %s', async (_label, expiresAt) => {
  const { requests } = await openPublicationEditor(expiresAt);
  const anyone = await waitFor(
    () => document.querySelectorAll<HTMLInputElement>('input[name="audience"]')[1],
  );
  click(anyone);
  click(button('Save changes'));
  const update = await waitFor(() =>
    requests.find(({ method, path }) => method === 'PATCH' && path === publication),
  );
  expect(update.body).toEqual({ audience: 'anyone' });
});

it('sends a null expiry when the publisher clears the field', async () => {
  const { requests } = await openPublicationEditor('2099-07-14T08:18:34.125Z');
  const field = await waitFor(() =>
    document.querySelector<HTMLInputElement>('input[type="datetime-local"]'),
  );
  typeInto(field, '');
  click(button('Save changes'));
  const update = await waitFor(() =>
    requests.find(({ method, path }) => method === 'PATCH' && path === publication),
  );
  expect(update.body).toEqual({ audience: 'organization', expiresAt: null });
});

function stubBlobUrls() {
  const create = vi.fn((blob: Blob) => `blob:http://localhost/${blob.type}`);
  vi.stubGlobal(
    'URL',
    class extends URL {
      static override createObjectURL = create;
      static override revokeObjectURL = vi.fn();
    },
  );
  return create;
}

it.each([
  ['image/png', 'img'],
  ['video/mp4', 'video'],
  ['text/plain', 'pre'],
  ['application/pdf', 'iframe'],
  ['text/html', 'iframe[sandbox=""]'],
  ['application/xhtml+xml', 'iframe[sandbox=""]'],
  ['application/zip', 'a[download]'],
])('opens an anonymous %s snapshot with the appropriate viewer', async (mediaType, selector) => {
  stubBlobUrls();
  await renderApp({
    route: publicLink,
    authenticated: false,
    mock: { publishedArtifactMediaType: mediaType },
  });
  const preview = await waitFor(() => document.querySelector(selector));
  expect(preview).toBeTruthy();
  if (mediaType === 'text/html' || mediaType === 'application/xhtml+xml') {
    expect(preview.getAttribute('srcdoc')).toContain("default-src 'none'");
  }
  expect(document.querySelectorAll('iframe[src^="blob:"]')).toHaveLength(
    mediaType === 'application/pdf' ? 1 : 0,
  );
  expect(document.querySelector('a[download]')?.getAttribute('href')).toBe(
    'blob:http://localhost/application/octet-stream',
  );
  expect(hasText('Version 2')).toBe(true);
});

it('renders SVG in a sandbox and offers only a neutral download URL', async () => {
  const create = stubBlobUrls();
  await renderApp({
    route: publicLink,
    authenticated: false,
    mock: { publishedArtifactMediaType: 'image/svg+xml' },
  });
  const image = await waitFor(() => document.querySelector('iframe[sandbox=""]'));
  expect(image.getAttribute('srcdoc')).toContain('<svg');
  expect(image.getAttribute('src')).toBeNull();
  expect(document.querySelector('a[download]')?.getAttribute('href')).toBe(
    'blob:http://localhost/application/octet-stream',
  );
  expect(create.mock.calls.map(([blob]) => blob.type)).toEqual(['application/octet-stream']);
});

it('preserves the PDF preview type when content changes after reading metadata', async () => {
  const create = stubBlobUrls();
  await renderApp({
    route: publicLink,
    authenticated: false,
    mock: { publishedArtifactMediaType: 'application/pdf' },
    respond: ({ pathname }) =>
      pathname === PUBLISHED_ARTIFACT_CONTENT_PATH
        ? { status: 200, contentType: 'text/plain', body: 'The publication advanced.' }
        : undefined,
  });
  const frame = await waitFor(() => document.querySelector('iframe'));
  expect(frame.getAttribute('src')).toBe('blob:http://localhost/application/pdf');
  expect(create.mock.calls.map(([blob]) => blob.type)).toEqual([
    'application/octet-stream',
    'application/pdf',
  ]);
});

it('handles a missing publication and routes organization viewers through sign-in', async () => {
  await renderApp({
    route: publicLink,
    authenticated: false,
    mock: { publishedArtifactState: 'missing' },
  });
  await waitFor(() => hasText('Artifact unavailable'));
  cleanup();
  stubBlobUrls();
  const reload = vi.spyOn(publicationNavigation, 'reload').mockImplementation(() => undefined);
  const app = await renderApp({
    route: publicLink,
    authenticated: false,
    mock: { publishedArtifactState: 'organization' },
  });
  await waitFor(() => app.router.state.location.pathname === '/login');
  expect(app.router.state.location.href.includes(publicationFixtureToken)).toBe(false);
  typeInto(await waitFor(() => field<HTMLInputElement>('Email')), 'you@example.com');
  typeInto(await waitFor(() => field<HTMLInputElement>('Password')), 'test-password');
  click(button('Log in'));
  await waitFor(() => reload.mock.calls.length === 1);
  expect(reload).toHaveBeenCalledWith(publicationFixtureToken);
  expect(app.requests.filter(({ path }) => path === PUBLISHED_ARTIFACT_PATH)).toHaveLength(1);
  cleanup();
  await renderApp({ route: publicLink, mock: { publishedArtifactState: 'organization' } });
  await waitFor(() => hasText('Version 2'));
});

it('saves the anonymous publication policy toggle', async () => {
  const path = `/api/organizations/${team.id}/policies`;
  let policy = {};
  const app = await renderApp({
    route: '/settings/organization/policies',
    mock: { organizationAccount: organizationAccount('owner') },
    respond: ({ pathname, method, body }) => {
      if (pathname !== path) return undefined;
      if (method === 'PUT') policy = body as object;
      return json(200, { policy, instanceDefaults: {}, affectedProjects: [] });
    },
  });
  const toggle = await waitFor(() =>
    document.querySelector<HTMLInputElement>('input[name="blockAnonymousArtifacts"]'),
  );
  expect(toggle.checked).toBe(false);
  click(toggle);
  click(button('Save policies'));
  await waitFor(() => hasText('Policies saved.'));
  expect(app.requests).toContainEqual({
    method: 'PUT',
    path,
    body: { allowAnonymousArtifactLinks: false },
  });
});

it('keeps the existing anonymous link policy visible to organization administrators', async () => {
  await renderApp({
    route: '/settings/organization/policies',
    mock: { organizationAccount: organizationAccount('admin'), publicationPolicy: true },
  });
  const toggle = await waitFor(() =>
    document.querySelector<HTMLInputElement>('input[name="blockAnonymousArtifacts"]'),
  );
  expect(toggle.checked).toBe(true);
  expect(toggle.disabled).toBe(true);
  expect(button('Save policies').hasAttribute('disabled')).toBe(false);
});
