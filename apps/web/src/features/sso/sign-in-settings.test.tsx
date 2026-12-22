// @vitest-environment jsdom
import { SIGN_IN_SETTINGS_PAGE_PATH, SIGN_IN_SETTINGS_PATH } from '@app/protocol';
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { field, hasText, named, renderApp, typeInto, waitFor } from '../../../test/app';
import { button, cleanup, click } from '../../../test/dom';
import { lifetimeParts, lifetimeText } from './sign-in-settings';

const page = SIGN_IN_SETTINGS_PAGE_PATH;

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function patches(app: Awaited<ReturnType<typeof renderApp>>) {
  return app.requests
    .filter(({ method, path }) => method === 'PATCH' && path === SIGN_IN_SETTINGS_PATH)
    .map(({ body }) => body);
}

function chooseUnit(unit: 'days' | 'hours'): void {
  const select = document.querySelector<HTMLSelectElement>('select[aria-label="Unit"]')!;
  act(() => {
    select.value = unit;
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

describe('lifetime in words', () => {
  it('uses days for whole days and hours otherwise', () => {
    expect(lifetimeParts(720)).toEqual({ amount: 30, unit: 'days' });
    expect(lifetimeParts(36)).toEqual({ amount: 36, unit: 'hours' });
    expect(lifetimeText(24)).toBe('1 day');
    expect(lifetimeText(1)).toBe('1 hour');
    expect(lifetimeText(168)).toBe('7 days');
  });
});

it('is reached from the navigation, with the login lifetime above single sign-on', async () => {
  const app = await renderApp({ route: '/settings/source-control' });
  click(await waitFor(() => named<HTMLAnchorElement>('nav a', 'Sign-in')));
  const amount = await waitFor(() => field<HTMLInputElement>('Stay signed in for'));
  expect(app.router.state.location.pathname).toBe(page);
  expect(document.querySelector('main h2')?.textContent).toBe('Sign-in');
  expect(amount.value).toBe('7');
  expect(hasText('Overrides the server default of 30 days.')).toBe(true);
  const groups = [...document.querySelectorAll('main section h3')].map((h) => h.textContent);
  expect(groups.slice(0, 2)).toEqual(['Stay signed in for', 'Single sign-on']);
  await waitFor(() => document.querySelector('ul[aria-label="Identity providers"]'));
});

it('saves a lifetime in hours and refuses more than a year', async () => {
  const app = await renderApp({ route: page });
  const amount = await waitFor(() => field<HTMLInputElement>('Stay signed in for'));
  typeInto(amount, '400');
  click(button('Save'));
  await waitFor(() => hasText('A login can last one year at most (365 days).'));
  expect(patches(app)).toEqual([]);

  typeInto(amount, '36');
  chooseUnit('hours');
  click(button('Save'));
  await waitFor(() => document.querySelector('[role=status]')?.textContent === 'Saved.');
  expect(patches(app)).toEqual([{ sessionHours: 36 }]);
  expect(hasText('Overrides the server default of 30 days.')).toBe(true);
});

it('puts the lifetime back to the server default', async () => {
  const app = await renderApp({ route: page });
  click(await waitFor(() => button('Reset the login lifetime to the server default')));
  await waitFor(() => field<HTMLInputElement>('Stay signed in for')?.value === '30');
  expect(patches(app)).toEqual([{ sessionHours: null }]);
  expect(hasText('Server default: 30 days.')).toBe(true);
});

it('offers a retry when the settings cannot be read', async () => {
  await renderApp({ route: page, mock: { installationSettingsState: 'failed' } });
  await waitFor(() => hasText('Could not load the sign-in settings'));
  expect(button('Retry')).toBeTruthy();
});
