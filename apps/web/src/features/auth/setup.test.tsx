// @vitest-environment jsdom
import { onlineManager } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { field, hasText, named, renderApp, typeInto, waitFor } from '../../../test/app';
import { click, cleanup, focused } from '../../../test/dom';
import { workerBySlug, type MockResponse } from '../../../test/fixtures/v2';
import { FIXTURE_SETUP_TOKEN } from '../../../test/fixtures/v2/auth/setup.ts';

afterEach(() => {
  onlineManager.setOnline(true);
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

/**
 * An error answer shaped like the server's.
 *
 * @param status - HTTP status.
 * @param error - Reason phrase.
 * @param message - Message.
 * @returns The response.
 */
function apiError(status: number, error: string, message: string): MockResponse {
  return {
    status,
    contentType: 'application/json',
    body: JSON.stringify({ statusCode: status, error, message }),
  };
}

/**
 * Fills the setup form and submits it.
 *
 * @param values - Field values; the confirmation repeats the password unless given.
 */
function submitSetup(values: {
  token?: string;
  email?: string;
  password?: string;
  confirm?: string;
}): void {
  const password = values.password ?? 'a-strong-password';
  typeInto(field<HTMLInputElement>('Setup token')!, values.token ?? FIXTURE_SETUP_TOKEN);
  typeInto(field<HTMLInputElement>('Email')!, values.email ?? 'you@example.com');
  typeInto(field<HTMLInputElement>('Password')!, password);
  typeInto(field<HTMLInputElement>('Confirm password')!, values.confirm ?? password);
  click(named<HTMLButtonElement>('button', 'Create account')!);
}

/**
 * Waits for the form's alert to show a message.
 *
 * @param text - Text the alert must contain.
 * @returns The alert.
 */
function alertWith(text: string): Promise<HTMLElement> {
  return waitFor(() => {
    const alert = document.getElementById('setup-error');
    return alert?.textContent.includes(text) === true ? alert : null;
  });
}

describe('first-run setup', () => {
  it('replaces the login page while no account exists, then logs the new admin in', async () => {
    const target = `/sessions/${workerBySlug('elf-run').summary.id}`;
    const { router, requests } = await renderApp({
      route: target,
      authenticated: false,
      mock: { setupNeeded: true },
    });
    expect(router.state.location.pathname).toBe('/setup');
    expect(document.title).toContain('Set up');
    expect(hasText('Create the instance administrator account')).toBe(true);
    expect(hasText('The first account on this server becomes the instance administrator.')).toBe(
      true,
    );

    submitSetup({ token: ` ${FIXTURE_SETUP_TOKEN}\n`, email: ' you@example.com ' });
    await waitFor(() => router.state.location.pathname === '/');
    expect(
      requests.find((request) => request.path === '/api/setup' && request.method === 'POST')?.body,
    ).toEqual({
      token: FIXTURE_SETUP_TOKEN,
      email: 'you@example.com',
      password: 'a-strong-password',
    });
    // Logged in by the setup itself: no login request, the account is in the sidebar.
    expect(requests.some((request) => request.path === '/api/auth/login')).toBe(false);
    await waitFor(() => named('nav button', 'Account: you'));
  });

  it('shows the login page, not the setup page, once an account exists', async () => {
    const { router } = await renderApp({ route: '/setup', authenticated: false });
    expect(router.state.location.pathname).toBe('/login');
    expect(named('button', 'Log in')).not.toBeNull();
  });

  it('shows the login page when the server cannot tell (no setup route)', async () => {
    const { router } = await renderApp({
      route: '/login',
      authenticated: false,
      respond: (request) =>
        request.pathname === '/api/setup'
          ? apiError(404, 'Not Found', 'Cannot GET /api/setup')
          : undefined,
    });
    expect(router.state.location.pathname).toBe('/login');
    expect(named('button', 'Log in')).not.toBeNull();
  });

  it('opens the login page when the browser is offline (the setup check cannot pause it)', async () => {
    let offline = false;
    const { router } = await renderApp({
      route: '/',
      respond: () => (offline ? Promise.reject(new TypeError('Failed to fetch')) : undefined),
    });
    offline = true;
    onlineManager.setOnline(false);
    click(named<HTMLButtonElement>('button', 'Account: you')!);
    click(named('[aria-label="Account"] button', 'Log out')!);
    await waitFor(() => router.state.location.pathname === '/login');
    await waitFor(() => named('button', 'Log in'));
  });

  it('checks the length and the confirmation before sending anything', async () => {
    const { requests } = await renderApp({
      route: '/setup',
      authenticated: false,
      mock: { setupNeeded: true },
    });
    submitSetup({ password: 'short', confirm: 'short' });
    await waitFor(() => hasText('Use at least 8 characters.'));
    expect(field('Password')!.getAttribute('aria-invalid')).toBe('true');
    expect(focused()).toBe(field('Password'));

    submitSetup({ password: 'a-strong-password', confirm: 'another-password' });
    await waitFor(() => hasText('The passwords do not match.'));
    expect(hasText('Use at least 8 characters.')).toBe(false);
    const confirmation = field('Confirm password')!;
    expect(focused()).toBe(confirmation);
    expect(confirmation.getAttribute('aria-invalid')).toBe('true');
    expect(
      document.getElementById(confirmation.getAttribute('aria-describedby')!)?.textContent,
    ).toBe('The passwords do not match.');
    expect(requests.some((request) => request.method === 'POST')).toBe(false);
  });

  it('says when the token is wrong, and stays on the page', async () => {
    const { router } = await renderApp({
      route: '/setup',
      authenticated: false,
      mock: { setupNeeded: true },
    });
    submitSetup({ token: 'not-the-token' });
    const alert = await alertWith('Invalid setup token.');
    expect(alert.getAttribute('role')).toBe('alert');
    expect(router.state.location.pathname).toBe('/setup');
  });

  it.each([
    [
      'an expired token',
      apiError(
        403,
        'Forbidden',
        'The setup token has expired. Restart the server to print a new one in its logs.',
      ),
      'The setup token has expired.',
    ],
    [
      'a password the server refuses',
      apiError(400, 'Bad Request', 'The new password cannot be the placeholder from .env.example'),
      'placeholder',
    ],
    [
      'throttling',
      apiError(429, 'Too Many Requests', 'Too many setup attempts. Wait a minute, then try again.'),
      'Too many setup attempts.',
    ],
  ])('shows the server message for %s', async (_case, answer, text) => {
    await renderApp({
      route: '/setup',
      authenticated: false,
      mock: { setupNeeded: true },
      respond: (request) =>
        request.method === 'POST' && request.pathname === '/api/setup' ? answer : undefined,
    });
    submitSetup({});
    await alertWith(text);
  });

  it('offers the login page when someone else finished the setup meanwhile', async () => {
    let finishedElsewhere = false;
    const { router } = await renderApp({
      route: '/setup',
      authenticated: false,
      mock: { setupNeeded: true },
      respond: (request) => {
        if (request.pathname !== '/api/setup') return undefined;
        if (request.method === 'POST') {
          finishedElsewhere = true;
          return apiError(
            409,
            'Conflict',
            'Setup is not available: an account already exists. Log in instead.',
          );
        }
        return finishedElsewhere
          ? { status: 200, contentType: 'application/json', body: '{"needed":false}' }
          : undefined;
      },
    });
    submitSetup({});
    await alertWith('an account already exists');
    click(named<HTMLAnchorElement>('a', 'Go to the login page')!);
    await waitFor(() => router.state.location.pathname === '/login');
    await waitFor(() => named('button', 'Log in'));
    expect(document.getElementById('setup-error')).toBeNull();
  });
});
