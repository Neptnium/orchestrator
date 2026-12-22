// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { AGENT_ACCOUNTS_SETTINGS_PAGE_PATH } from '@app/protocol';
import { named, renderApp, typeInto, waitFor } from '../../../test/app';
import { cleanup, click } from '../../../test/dom';
import { organizationAccount } from '../../../test/fixtures/v2/organizations/data';
import { ACCOUNT_SETTINGS_PATH } from './paths';

const NAV = 'nav[aria-label="Settings sections"]';
const ORG = `${NAV} [role="group"][aria-label="Organization"]`;
const INSTANCE = `${NAV} [role="group"][aria-label="Instance"]`;

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

it('replaces the project sidebar with settings navigation and keeps a settings Back target', async () => {
  const { router } = await renderApp({ route: '/archived' });
  click(named<HTMLButtonElement>('nav button', 'Settings')!);
  await waitFor(() => router.state.location.pathname === ACCOUNT_SETTINGS_PATH);
  expect(document.querySelector('nav[aria-label="Main"]')).toBeNull();
  expect(named(`${NAV} a`, 'Account')?.getAttribute('aria-current')).toBe('page');
  expect(
    document.querySelectorAll(`${NAV} a[href="${AGENT_ACCOUNTS_SETTINGS_PAGE_PATH}"]`),
  ).toHaveLength(1);
  expect(named(`${INSTANCE} a`, 'Source control')).not.toBeNull();
  expect(named(`${INSTANCE} a`, 'Agents and models')).not.toBeNull();
  expect(named(`${ORG} a`, 'Agents and models')).toBeNull();
  expect(named(`${NAV} [aria-label="Personal"] a`, 'Agents and models')).toBeNull();

  click(named(`${NAV} a`, 'Tokens')!);
  await waitFor(() => named('main h2', 'Tokens'));
  click(named(`${NAV} button`, 'Back')!);
  await waitFor(() => router.state.location.pathname === '/archived');
  expect(named('nav button', 'Settings')).not.toBeNull();
});

it('shows only personal sections and Knowledge (Context) to an organization member without admin access', async () => {
  await renderApp({
    route: ACCOUNT_SETTINGS_PATH,
    mock: { organizationAccount: organizationAccount('member') },
  });
  expect(
    Array.from(document.querySelectorAll(`${ORG} a`)).map((link) => link.textContent.trim()),
  ).toEqual(['Knowledge']);
  expect(named(`${NAV} a`, 'Notifications')).not.toBeNull();
  expect(named(`${NAV} a`, 'Agents and models')).toBeNull();
  expect(document.querySelector(INSTANCE)).toBeNull();

  typeInto(named<HTMLInputElement>(`${NAV} input`, 'Search settings')!, 'source control');
  expect(document.querySelector(ORG)).toBeNull();
  expect(named('main p[role="status"]', 'No matching settings.')).not.toBeNull();
});

it('filters section and row labels and opens a result', async () => {
  const { router } = await renderApp({ route: ACCOUNT_SETTINGS_PATH });
  const input = named<HTMLInputElement>(`${NAV} input`, 'Search settings')!;
  typeInto(input, ' expiry ');
  expect(named(`${NAV} a`, 'Tokens')).not.toBeNull();
  expect(named(`${NAV} a`, 'Notifications')).toBeNull();
  expect(named('main a', 'Expiry')).not.toBeNull();
  expect(named('main a', 'Create a token')).toBeNull();
  typeInto(input, 'Tokens');
  expect(named('main a', 'Create a token')).not.toBeNull();
  click(named('main a', 'Expiry')!);
  await waitFor(() => router.state.location.pathname === '/settings/tokens');
  expect(named('main h2', 'Tokens')).not.toBeNull();
  expect(input.value).toBe('');
});

it('moves settings navigation to the phone drawer and falls back home from a direct link', async () => {
  const { router } = await renderApp({ route: ACCOUNT_SETTINGS_PATH, mobile: true });
  expect(document.querySelector(NAV)).toBeNull();
  click(named<HTMLButtonElement>('button', 'Open navigation')!);
  expect(named(`${NAV} a`, 'Account')).not.toBeNull();
  expect(document.querySelector('[role="dialog"] ' + NAV)).not.toBeNull();
  click(named(`${NAV} button`, 'Back')!);
  await waitFor(() => router.state.location.pathname === '/');
  expect(document.querySelector('[role="dialog"][aria-label="Navigation"]')).toBeNull();
});

it('logs out from the Account section', async () => {
  const { router, requests } = await renderApp({ route: ACCOUNT_SETTINGS_PATH });
  click(named('main button', 'Log out')!);
  await waitFor(() => router.state.location.pathname === '/login');
  expect(requests.some(({ path }) => path === '/api/auth/logout')).toBe(true);
});
