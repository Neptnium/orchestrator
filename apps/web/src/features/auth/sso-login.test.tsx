// @vitest-environment jsdom
import { ssoStartPath } from '@app/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { field, hasText, named, renderApp, typeInto, waitFor } from '../../../test/app';
import { button, cleanup, click } from '../../../test/dom';
import { error, json } from '../../../test/fixtures/v2/responses.ts';
import { SSO_AUTHORIZATION_URL } from '../../../test/fixtures/v2/sso/data.ts';
import { browserNavigation } from '../source-control/api';
import { validateLoginSearch } from './login-route';
import { SSO_ERROR_TEXT } from './sso-errors';

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** Two providers, as `GET /api/auth/sso` lists them. */
const PROVIDERS = [
  { slug: 'okta', displayName: 'Okta' },
  { slug: 'keycloak', displayName: 'Keycloak' },
];

/** The sign-in buttons, in order. */
function ssoButtons(): HTMLButtonElement[] {
  return Array.from(
    document.querySelectorAll<HTMLButtonElement>('ul[aria-label="Single sign-on"] button'),
  );
}

describe('the login page with identity providers', () => {
  it('shows the password form alone when the server has none', async () => {
    await renderApp({ route: '/login', authenticated: false });
    await waitFor(() => field('Email'));
    expect(ssoButtons()).toEqual([]);
    expect(hasText('Use the account set up on this server.')).toBe(true);
    expect(named('button', 'Log in')).not.toBeNull();
  });

  it('offers one button per provider before the password form', async () => {
    await renderApp({
      route: '/login',
      authenticated: false,
      mock: { ssoLoginProviders: PROVIDERS },
    });
    await waitFor(() => ssoButtons().length === 2);
    expect(ssoButtons().map((entry) => entry.textContent)).toEqual([
      'Sign in with Okta',
      'Sign in with Keycloak',
    ]);
    const list = document.querySelector('ul[aria-label="Single sign-on"]');
    const form = document.querySelector('form');
    if (list === null || form === null) throw new Error('No list or form');
    // The buttons come first, then the password form.
    expect(list.compareDocumentPosition(form) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(field('Password')).not.toBeNull();
    expect(
      hasText('Sign in with your identity provider, or with the account set up on this server.'),
    ).toBe(true);
  });

  it('starts a sign-in for the page to open afterwards and sends the browser to the provider', async () => {
    const assign = vi.spyOn(browserNavigation, 'assign').mockImplementation(() => undefined);
    const { requests } = await renderApp({
      route: '/login?redirect=%2Fprojects%2Fabc',
      authenticated: false,
      mock: { ssoLoginProviders: PROVIDERS },
    });
    await waitFor(() => ssoButtons().length === 2);
    click(button('Sign in with Okta'));
    await waitFor(() => assign.mock.calls.length === 1);
    expect(assign).toHaveBeenCalledWith(SSO_AUTHORIZATION_URL);
    expect(requests.find((request) => request.path === ssoStartPath('okta'))).toEqual({
      method: 'POST',
      path: '/api/auth/sso/okta/start',
      body: { redirect: '/projects/abc' },
    });
    // While the browser leaves, the buttons wait.
    expect(named('button', 'Opening Okta…')).not.toBeNull();
    expect(ssoButtons().every((entry) => entry.disabled)).toBe(true);
  });

  it('starts SAML login through its own route and preserves the return path', async () => {
    const assign = vi.spyOn(browserNavigation, 'assign').mockImplementation(() => undefined);
    const path = '/api/auth/saml/directory/start';
    const { requests } = await renderApp({
      route: '/login?redirect=%2Fprojects',
      authenticated: false,
      mock: { ssoLoginProviders: [{ slug: 'directory', displayName: 'Directory', saml: true }] },
      respond: ({ pathname }) =>
        pathname === path ? json(200, { authorizationUrl: SSO_AUTHORIZATION_URL }) : undefined,
    });
    click(await waitFor(() => named<HTMLButtonElement>('button', 'Sign in with Directory')));
    await waitFor(() => assign.mock.calls.length === 1);
    expect(assign).toHaveBeenCalledWith(SSO_AUTHORIZATION_URL);
    expect(requests).toContainEqual({ method: 'POST', path, body: { redirect: '/projects' } });
  });

  it('says why a sign-in could not start, and lets the user try again', async () => {
    const assign = vi.spyOn(browserNavigation, 'assign').mockImplementation(() => undefined);
    await renderApp({
      route: '/login',
      authenticated: false,
      mock: { ssoLoginProviders: PROVIDERS },
      respond: (request) =>
        request.pathname === ssoStartPath('okta')
          ? error(502, 'Bad Gateway', 'Okta could not be reached. Try again in a moment.')
          : undefined,
    });
    await waitFor(() => ssoButtons().length === 2);
    click(button('Sign in with Okta'));
    const alert = await waitFor(() => document.getElementById('sso-error'));
    expect(alert.getAttribute('role')).toBe('alert');
    expect(alert.textContent).toBe(
      'Could not open Okta: Okta could not be reached. Try again in a moment.',
    );
    expect(ssoButtons().every((entry) => !entry.disabled)).toBe(true);
    expect(assign).not.toHaveBeenCalled();
  });

  it('explains a failed sign-in from the URL, and drops it when dismissed', async () => {
    const { router } = await renderApp({
      route: '/login?sso_error=domain_not_allowed&redirect=%2Fprojects',
      authenticated: false,
      mock: { ssoLoginProviders: PROVIDERS },
    });
    const alert = await waitFor(() => document.getElementById('sso-error'));
    expect(alert.getAttribute('role')).toBe('alert');
    expect(alert.textContent).toBe(SSO_ERROR_TEXT.domain_not_allowed);
    click(button('Dismiss message'));
    await waitFor(() => document.getElementById('sso-error') === null);
    expect(router.state.location.search).toEqual({ redirect: '/projects' });
  });

  it('drops a failed sign-in’s message when the user logs in with a password', async () => {
    const { router } = await renderApp({
      route: '/login?sso_error=denied',
      authenticated: false,
    });
    await waitFor(() => document.getElementById('sso-error'));
    typeInto(field<HTMLInputElement>('Email')!, 'you@example.com');
    typeInto(field<HTMLInputElement>('Password')!, 'secret');
    click(named<HTMLButtonElement>('button', 'Log in')!);
    await waitFor(() => router.state.location.pathname === '/');
  });

  it('shows the server’s refusal of a password login for an account that must use a provider', async () => {
    await renderApp({
      route: '/login',
      authenticated: false,
      mock: { ssoLoginProviders: PROVIDERS },
      respond: (request) =>
        request.pathname === '/api/auth/login'
          ? json(403, {
              statusCode: 403,
              error: 'Forbidden',
              message: 'Password login is off for this account: sign in with Okta.',
              code: 'sso_required',
            })
          : undefined,
    });
    typeInto(field<HTMLInputElement>('Email')!, 'you@example.com');
    typeInto(field<HTMLInputElement>('Password')!, 'secret');
    click(named<HTMLButtonElement>('button', 'Log in')!);
    await waitFor(
      () =>
        document.getElementById('login-error')?.textContent ===
        'Password login is off for this account: sign in with Okta.',
    );
  });

  it('keeps the password form when the providers cannot be read', async () => {
    await renderApp({
      route: '/login',
      authenticated: false,
      respond: (request) =>
        request.pathname === '/api/auth/sso' ? error(404, 'Not Found', 'Cannot GET') : undefined,
    });
    await waitFor(() => field('Email'));
    expect(ssoButtons()).toEqual([]);
    expect(named('button', 'Log in')).not.toBeNull();
  });
});

describe('the login URL', () => {
  it('reads a failed sign-in’s code leniently and keeps redirects on this site', () => {
    expect(validateLoginSearch({ sso_error: 'state_expired' })).toEqual({
      sso_error: 'state_expired',
    });
    expect(validateLoginSearch({ sso_error: 'from_a_newer_server' })).toEqual({
      sso_error: 'internal',
    });
    expect(validateLoginSearch({ redirect: '/sessions/1' })).toEqual({ redirect: '/sessions/1' });
    for (const redirect of [
      '//evil.example.com',
      '/\\evil.example.com',
      'https://evil.example.com',
    ]) {
      expect(validateLoginSearch({ redirect })).toEqual({});
    }
  });
});
