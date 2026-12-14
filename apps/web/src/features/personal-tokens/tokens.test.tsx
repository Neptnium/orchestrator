// @vitest-environment jsdom
import { randomBytes, randomUUID } from 'node:crypto';
import { PERSONAL_TOKEN_PREFIX, PERSONAL_TOKENS_SETTINGS_PAGE_PATH } from '@app/protocol';
import { act } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { field, named, renderApp, typeInto, waitFor } from '../../../test/app';
import { cleanup, click } from '../../../test/dom';
import { json } from '../../../test/fixtures/v2/responses';

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

it('opens Tokens from user settings and shows the value only until dismissed', async () => {
  const credential = PERSONAL_TOKEN_PREFIX + randomBytes(32).toString('base64url');
  const metadata = {
    id: randomUUID(),
    name: 'Build status',
    scopes: ['project.read'],
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    lastUsedAt: null,
  };
  let created = false;
  const { router, requests } = await renderApp({
    route: '/',
    respond: (request) => {
      if (request.pathname !== '/api/auth/tokens') return undefined;
      if (request.method === 'POST') {
        created = true;
        return json(201, { ...metadata, token: credential });
      }
      return json(200, created ? [metadata] : []);
    },
  });
  click(named<HTMLButtonElement>('button', 'Account actions')!);
  click(named('[role="menuitem"]', 'Settings')!);
  click(await waitFor(() => named<HTMLAnchorElement>('nav a', 'Tokens')));
  await waitFor(() => router.state.location.pathname === PERSONAL_TOKENS_SETTINGS_PAGE_PATH);
  expect(
    named('nav[aria-label="Settings sections"] a', 'Tokens')?.getAttribute('aria-current'),
  ).toBe('page');
  typeInto(field<HTMLInputElement>('Name')!, metadata.name);
  click(named<HTMLLabelElement>('label', 'project.read')!);
  const expiry = document.querySelector<HTMLSelectElement>('main select')!;
  act(() => {
    expiry.value = '365';
    expiry.dispatchEvent(new Event('change', { bubbles: true }));
  });
  click(named<HTMLButtonElement>('button', 'Create token')!);
  const input = await waitFor(() => field<HTMLInputElement>('Token value'));
  expect(input.value === credential).toBe(true);
  expect(
    requests.find(({ method, path }) => method === 'POST' && path === '/api/auth/tokens')?.body,
  ).toEqual({ name: metadata.name, scopes: ['project.read'], expiresInDays: 365 });
  click(named<HTMLButtonElement>('button', 'Done')!);
  expect(field('Token value')).toBeNull();
  expect(await waitFor(() => named('button', 'Revoke Build status'))).toBeTruthy();
});
