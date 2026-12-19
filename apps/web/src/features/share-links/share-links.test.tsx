// @vitest-environment jsdom
import { SHARE_LINK_PAGE_PATH, SHARE_LINK_REDEEM_PATH } from '@app/protocol';
import { act } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { field, hasText, named, renderApp, typeInto, waitFor } from '../../../test/app';
import { button, cleanup, click } from '../../../test/dom';
import { organizationAccount, team } from '../../../test/fixtures/v2/organizations/data';
import { json } from '../../../test/fixtures/v2/responses';
import { sessionPresenceFixture } from '../../../test/fixtures/v2/session/presence/data';
import { project } from '../../../test/fixtures/v2/shared/project';
import { settingsHref } from '../project-settings/settings-url';
import {
  linkWriterPath,
  linkWriterStream,
  sharedLinkSessionPath,
  shareLinkFixtureToken,
} from './fixtures';

const redeemUrl = `${SHARE_LINK_PAGE_PATH}#${shareLinkFixtureToken}`;

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  localStorage.clear();
  vi.unstubAllGlobals();
});

function select(label: string, value: string) {
  const input = Array.from(document.querySelectorAll('select')).find(
    (entry) =>
      document.getElementById(entry.getAttribute('aria-labelledby') ?? '')?.textContent === label,
  );
  if (input === undefined) throw new Error(`Missing select: ${label}`);
  act(() => {
    input.value = value;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

it('creates and copies a link once from the session People section', async () => {
  const clipboard = vi.fn<(text: string) => Promise<void>>().mockResolvedValue();
  const previous = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: clipboard },
  });
  try {
    localStorage.setItem('shell.sidePanelOpen', 'true');
    const { requests } = await renderApp({
      route: sharedLinkSessionPath,
      mock: { shareLinkFixture: 'empty' },
    });
    click(await waitFor(() => named<HTMLButtonElement>('button', 'Share link')));
    expect(hasText('No active links')).toBe(true);
    select('Access', 'write');
    select('Who can join', 'instance');
    select('Expiry', '');
    click(button('Create link'));
    await waitFor(() => field('New link'));
    expect(requests).toContainEqual({
      method: 'POST',
      path: `/api${sharedLinkSessionPath}/share-links`,
      body: { role: 'write', scope: 'instance', expiresInHours: null },
    });
    click(button('Copy link'));
    await waitFor(() => hasText('Link copied'));
    expect(clipboard).toHaveBeenCalledWith(new URL(redeemUrl, window.location.origin).href);
    click(button('Cancel'));
    click(button('Share link'));
    expect(named('button', 'Copy link')).toBeNull();
  } finally {
    if (previous !== undefined) Object.defineProperty(navigator, 'clipboard', previous);
    else Reflect.deleteProperty(navigator, 'clipboard');
  }
});

it('creates project links with Watch access', async () => {
  const route = settingsHref(
    { pathname: `/projects/${project.id}/board`, search: {}, hash: '' },
    { projectId: project.id, tab: 'access' },
  );
  const { requests } = await renderApp({
    route,
    mock: {
      organizationAccount: organizationAccount('owner', true),
      sampleProject: { ...project, organizationId: team.id, visibility: 'private' },
      teamSharing: true,
      shareLinkFixture: 'active',
    },
  });
  click(await waitFor(() => named<HTMLButtonElement>('button', 'Share link')));
  expect(document.querySelector('[role="dialog"] option[value="write"]')).toBeNull();
  click(button('Create link'));
  await waitFor(() => field('New link'));
  expect(requests).toContainEqual({
    method: 'POST',
    path: `/api/projects/${project.id}/share-links`,
    body: { role: 'watch', scope: 'organization', expiresInHours: 168 },
  });
});

it('only revokes the active link after confirmation', async () => {
  localStorage.setItem('shell.sidePanelOpen', 'true');
  const { requests } = await renderApp({
    route: sharedLinkSessionPath,
    mock: { shareLinkFixture: 'active' },
  });
  click(await waitFor(() => named<HTMLButtonElement>('button', 'Share link')));
  expect(hasText('3 joined')).toBe(true);
  click(button('Revoke link 1'));
  expect(hasText('Revoke share link?')).toBe(true);
  click(button('Cancel'));
  expect(requests.some(({ method }) => method === 'DELETE')).toBe(false);
  click(button('Revoke link 1'));
  click(button('Revoke link'));
  await waitFor(() => hasText('No active links'));
  expect(requests.filter(({ method }) => method === 'DELETE')).toHaveLength(1);
});

it('signs in before redeeming, keeping the token out of the login URL', async () => {
  const { requests, router } = await renderApp({ route: redeemUrl, authenticated: false });
  const email = await waitFor(() => field('Email'));
  expect(router.state.location.pathname).toBe('/login');
  expect(router.state.location.search).toMatchObject({ redirect: SHARE_LINK_PAGE_PATH });
  expect(router.state.location.href).not.toContain(shareLinkFixtureToken);
  expect(requests.some(({ path }) => path === SHARE_LINK_REDEEM_PATH)).toBe(false);
  typeInto(email, 'alex@example.test');
  typeInto(await waitFor(() => field('Password')), 'fixture password');
  click(button('Log in'));
  await waitFor(() => router.state.location.pathname === sharedLinkSessionPath);
  expect(requests.filter(({ path }) => path === SHARE_LINK_REDEEM_PATH)).toEqual([
    { method: 'POST', path: SHARE_LINK_REDEEM_PATH, body: { token: shareLinkFixtureToken } },
  ]);
  expect(sessionStorage.length).toBe(0);
});

it('lets a session Write-link reader compose without member write controls', async () => {
  localStorage.setItem('shell.sidePanelOpen', 'true');
  const app = await renderApp({
    route: linkWriterPath,
    mock: { shareLinkFixture: 'link-reader' },
  });
  const composer = await waitFor(() => field('Message'));
  expect(composer.disabled).toBe(false);
  const permission = linkWriterStream.events.find((event) => event.type === 'permission.requested');
  if (permission === undefined) throw new Error('Expected a pending permission request');
  await waitFor(() => hasText(permission.payload.title));
  await waitFor(() => hasText('Repository'));
  expect(named('button', 'Allow')).toBeNull();
  expect(named('button', 'Deny')).toBeNull();
  expect(named('button', 'Stop session')).toBeNull();
  expect(named('button', 'Browser')).toBeNull();
  expect(field('Search or enter a URL')).toBeNull();
  const form = composer.closest('form')!;
  for (const prefix of [
    'Stop',
    'Cancel queued message',
    'Edit queued message',
    'Move queued message',
    'Model:',
    'Effort:',
    'Account',
    'Approval mode:',
  ]) {
    expect(form.querySelector(`button[aria-label^="${prefix}"]`)).toBeNull();
  }
  typeInto(composer, 'Please review this session');
  click(button('Queue message'));
  await waitFor(() => composer.value === '');
  expect(app.requests).toContainEqual({
    method: 'POST',
    path: `/api${linkWriterPath}/prompts`,
    body: { text: 'Please review this session' },
  });
  expect(app.requests.some(({ path }) => path.includes('/composer-lease/'))).toBe(false);

  act(() => {
    app.streams[0]?.send('status', { ...linkWriterStream.status, canPrompt: false });
  });
  await waitFor(() => field('Message') === null);
});

it('keeps a Write-link reader read-only while a member holds the composer lease', async () => {
  let leaseHeld = true;
  const presence = `/api${linkWriterPath}/presence`;
  const app = await renderApp({
    route: linkWriterPath,
    mock: { shareLinkFixture: 'link-reader' },
    respond: ({ method, pathname }) =>
      method === 'GET' && pathname === presence
        ? json(200, sessionPresenceFixture(leaseHeld ? 'held' : 'available'))
        : undefined,
  });
  await waitFor(() => hasText('Alex is writing…'));
  const message = await waitFor(() => field<HTMLTextAreaElement>('Message'));
  expect(message.readOnly).toBe(true);
  expect(button('Queue message').disabled).toBe(true);
  expect(named('button', 'Take over')).toBeNull();

  leaseHeld = false;
  act(() => app.eventStreams[`${presence}/stream`]?.send('refresh', {}));
  await waitFor(() => !message.readOnly);
  typeInto(message, 'Please continue');
  click(button('Queue message'));
  await waitFor(() => message.value === '');
});

it('opens a redeemed project and explains expired or revoked links', async () => {
  const { router } = await renderApp({
    route: redeemUrl,
    mock: { shareLinkTarget: { kind: 'project', resourceId: project.id } },
  });
  await waitFor(() => router.state.location.pathname.startsWith(`/projects/${project.id}`));
  cleanup();
  await renderApp({ route: redeemUrl, mock: { shareLinkFixture: 'unavailable' } });
  const alert = await waitFor(() => document.querySelector('[role="alert"]'));
  expect(alert.textContent).toContain('It may have expired or been revoked.');
  expect(sessionStorage.length).toBe(0);
});
