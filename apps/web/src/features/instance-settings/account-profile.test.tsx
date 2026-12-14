// @vitest-environment jsdom
import type { Me } from '@app/protocol';
import { act } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { field, named, renderApp, typeInto, waitFor } from '../../../test/app';
import { cleanup, click } from '../../../test/dom';
import { account, type MockResponse } from '../../../test/fixtures/v2';
import { ACCOUNT_SETTINGS_PATH } from './paths';

const profilePath = '/api/auth/me';
const avatarPath = `${profilePath}/avatar`;
const avatarUrl = `${avatarPath}?v=cf95bd41-d94b-43f8-94c9-f314a45ea2a0`;

function response(profile: Me): MockResponse {
  return { status: 200, contentType: 'application/json', body: JSON.stringify(profile) };
}

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

it.each([
  ['/archived', 'nav'],
  [ACCOUNT_SETTINGS_PATH, 'main'],
])(
  'shows the name and picture in %s, with an initial if the picture fails to load',
  async (route, scope) => {
    await renderApp({
      route,
      respond: ({ pathname }) =>
        pathname === profilePath
          ? response({ ...account, displayName: 'Profile Name', avatarUrl })
          : undefined,
    });
    const image = document.querySelector(`${scope} img[src="${avatarUrl}"]`);
    expect(image).not.toBeNull();
    expect(named(`${scope} :is(span, div)`, 'Profile Name')).not.toBeNull();
    const avatar = image?.parentElement;
    act(() => {
      image?.dispatchEvent(new Event('error'));
    });
    expect(avatar?.textContent).toBe('P');
    expect(avatar?.className).toMatch(/\bbg-(blue|pink|orange|green|red|violet)\b/);
    expect(document.querySelector(scope)?.textContent.includes(account.email)).toBe(
      scope === 'main',
    );
  },
);

it.each([
  ['/archived', 'nav'],
  [ACCOUNT_SETTINGS_PATH, 'main'],
])('falls back to the email local part and colored initial in %s', async (route, scope) => {
  await renderApp({ route });
  expect(named(`${scope} :is(span, div)`, 'you')).not.toBeNull();
  const initial = named(`${scope} span[aria-hidden="true"]`, 'Y');
  expect(initial?.className).toMatch(/\bbg-(blue|pink|orange|green|red|violet)\b/);
  expect(initial?.querySelector('img')).toBeNull();
});

it('saves the name, uploads a picture, and removes it from the Account page', async () => {
  let profile = { ...account };
  const { requests } = await renderApp({
    route: ACCOUNT_SETTINGS_PATH,
    respond: ({ method, pathname }) => {
      if (pathname === profilePath && method === 'PATCH')
        profile = { ...profile, displayName: 'New Name' };
      if (pathname === avatarPath && method === 'PUT') profile = { ...profile, avatarUrl };
      if (pathname === avatarPath && method === 'DELETE')
        profile = { ...profile, avatarUrl: undefined };
      if (pathname === profilePath || pathname === avatarPath) return response(profile);
      return undefined;
    },
  });
  typeInto(field('Display name')!, ' New Name ');
  click(named('main button', 'Save name')!);
  await waitFor(() => named('main div', 'New Name'));
  expect(requests).toContainEqual({
    method: 'PATCH',
    path: profilePath,
    body: { displayName: 'New Name' },
  });

  const input = document.querySelector<HTMLInputElement>('main input[type="file"]')!;
  Object.defineProperty(input, 'files', {
    value: [new File(['test'], 'avatar.png', { type: 'image/png' })],
  });
  act(() => {
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await waitFor(() => document.querySelector(`main img[src="${avatarUrl}"]`));
  expect(requests).toContainEqual({ method: 'PUT', path: avatarPath, body: undefined });
  click(named('main button', 'Remove picture')!);
  await waitFor(() => document.querySelector(`main img[src="${avatarUrl}"]`) === null);
  expect(requests).toContainEqual({ method: 'DELETE', path: avatarPath, body: {} });
});
