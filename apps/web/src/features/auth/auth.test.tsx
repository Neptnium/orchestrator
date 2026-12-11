// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { field, hasText, named, renderApp, typeInto, waitFor } from '../../../test/app';
import { click, cleanup } from '../../../test/dom';
import { workerBySlug } from '../../../test/fixtures/v2';

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

describe('login', () => {
  it('sends a logged-out visitor to the login page, then back where they were going', async () => {
    const target = `/sessions/${workerBySlug('elf-run').summary.id}`;
    const { router, requests } = await renderApp({ route: target, authenticated: false });
    expect(router.state.location.pathname).toBe('/login');
    expect(router.state.location.search).toEqual({ redirect: target });

    typeInto(field<HTMLInputElement>('Email')!, ' you@example.com ');
    typeInto(field<HTMLInputElement>('Password')!, 'secret');
    click(named<HTMLButtonElement>('button', 'Log in')!);

    await waitFor(() => router.state.location.pathname === target);
    expect(requests.find((request) => request.path === '/api/auth/login')?.body).toEqual({
      email: 'you@example.com',
      password: 'secret',
    });
    await waitFor(() => hasText("OSINT easy : footing de l'elfe en GPX (elf-run)"));
  });

  it('shows the server message when the credentials are wrong', async () => {
    await renderApp({
      route: '/login',
      authenticated: false,
      respond: (request) =>
        request.pathname === '/api/auth/login'
          ? {
              status: 401,
              contentType: 'application/json',
              body: JSON.stringify({
                statusCode: 401,
                error: 'Unauthorized',
                message: 'Invalid email or password',
              }),
            }
          : undefined,
    });
    typeInto(field<HTMLInputElement>('Email')!, 'you@example.com');
    typeInto(field<HTMLInputElement>('Password')!, 'wrong');
    click(named<HTMLButtonElement>('button', 'Log in')!);
    const alert = await waitFor(() =>
      document.getElementById('login-error')?.textContent === 'Invalid email or password'
        ? document.getElementById('login-error')
        : null,
    );
    expect(alert.getAttribute('role')).toBe('alert');
  });

  it('logs out from the sidebar footer and clears the cache', async () => {
    const { router, requests } = await renderApp({ route: '/' });
    expect(hasText('you@example.com', document.querySelector('nav')!)).toBe(true);
    click(named<HTMLButtonElement>('button', 'Log out')!);
    await waitFor(() => router.state.location.pathname === '/login');
    expect(requests.some((request) => request.path === '/api/auth/logout')).toBe(true);
  });
});

describe('sidebar session list', () => {
  it('lists every session newest first, with its status and the open one selected', async () => {
    const elfRun = workerBySlug('elf-run');
    await renderApp({ route: `/sessions/${elfRun.summary.id}` });
    const nav = document.querySelector('nav[aria-label="Main"]')!;
    const links = await waitFor(() => {
      const found = Array.from(nav.querySelectorAll<HTMLAnchorElement>('a[href^="/sessions/"]'));
      return found.length === 10 ? found : null;
    });
    // Newest first: the last row of SPEC's table was created last.
    expect(links[0]?.textContent).toContain('Liste des challenges');
    expect(links.at(-1)?.textContent).toContain('(elf-run)');
    expect(links.at(-1)?.textContent).toContain('Working');
    expect(links.at(-1)?.getAttribute('aria-current')).toBe('page');
    expect(links.at(-1)?.querySelector('.shimmer')).not.toBeNull();
    const uart = links.find((link) => link.textContent.includes('toy-debug-port'));
    expect(uart?.textContent).toContain('Needs your input');
  });
});
