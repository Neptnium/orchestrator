// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { field, hasText, named, renderApp, typeInto, waitFor } from '../../../test/app';
import { click, cleanup, focused, press } from '../../../test/dom';
import { account, workerBySlug } from '../../../test/fixtures/v2';
import { footerAccount } from '../../../test/fixtures/v2/auth/account';
import { json } from '../../../test/fixtures/v2/responses';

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

  /** Layouts where the account footer, the only observer of the login query, is hidden. */
  const hiddenFooter: { layout: string; mobile: boolean; storage: Record<string, string> }[] = [
    { layout: 'a phone with the drawer closed', mobile: true, storage: {} },
    {
      layout: 'a desktop with the sidebar hidden',
      mobile: false,
      storage: { 'shell.sidebarOpen': 'false' },
    },
  ];

  it.each(hiddenFooter)(
    'goes to the login page when the stream closes on an expired login, on $layout',
    async ({ mobile, storage }) => {
      // Nothing on the page observes the login query then (the account footer is
      // in the hidden sidebar), so the stream itself must check it.
      for (const [key, value] of Object.entries(storage)) localStorage.setItem(key, value);
      const target = `/sessions/${workerBySlug('elf-run').summary.id}`;
      let expired = false;
      const { router, streams } = await renderApp({
        route: target,
        mobile,
        respond: (request) =>
          expired && request.pathname === '/api/auth/me'
            ? {
                status: 401,
                contentType: 'application/json',
                body: JSON.stringify({
                  statusCode: 401,
                  error: 'Unauthorized',
                  message: 'Not logged in',
                }),
              }
            : undefined,
      });
      await waitFor(() => hasText('Le checker valide le flag.'));
      expect(hasText('you@example.com')).toBe(false);

      expired = true;
      streams[0]!.fail();
      await waitFor(() => router.state.location.pathname === '/login');
      expect(router.state.location.search).toEqual({ redirect: target });
    },
  );

  it('logs out from the sidebar footer and clears the cache', async () => {
    const { router, requests } = await renderApp({ route: '/' });
    const sidebar = document.querySelector('nav')!;
    expect(hasText('you', sidebar)).toBe(true);
    expect(hasText('you@example.com', sidebar)).toBe(false);
    click(named<HTMLButtonElement>('button', 'Account: you')!);
    click(named('[aria-label="Account"] button', 'Log out')!);
    await waitFor(() => router.state.location.pathname === '/login');
    expect(requests.some((request) => request.path === '/api/auth/logout')).toBe(true);
  });
});

describe('account footer', () => {
  it.each(['desktop', 'rail', 'mobile'] as const)(
    'shows account details and restores focus on dismissal (%s)',
    async (mode) => {
      const mobile = mode === 'mobile';
      if (mode === 'rail') localStorage.setItem('shell.sidebarOpen', 'false');
      await renderApp({ route: '/', mobile, mock: { organizationAccount: footerAccount } });
      if (mobile) click(named('button', 'Open navigation')!);
      const trigger = named<HTMLButtonElement>(
        'nav button',
        `Account: ${footerAccount.displayName!}`,
      )!;
      trigger.focus();
      click(trigger);

      const popup = await waitFor(() => named('[role="dialog"]', 'Account'));
      const logOut = named('[aria-label="Account"] button', 'Log out')!;
      expect(popup.querySelectorAll('button')).toHaveLength(1);
      expect(popup.querySelector('hr')).not.toBeNull();
      expect(popup.textContent).toContain(footerAccount.displayName);
      expect(popup.textContent).toContain(footerAccount.email);
      expect(popup.textContent).toContain('Platform Studio · Owner');
      expect(logOut.classList.contains('text-red')).toBe(true);
      expect(trigger.getAttribute('aria-expanded')).toBe('true');
      expect(focused()).toBe(logOut);

      press(logOut, 'Escape');
      expect(popup.isConnected).toBe(false);
      expect(focused()).toBe(trigger);
      expect(trigger.getAttribute('aria-expanded')).toBe('false');
      if (mobile) expect(named('[role="dialog"]', 'Navigation')).not.toBeNull();

      click(trigger);
      const surface = mobile
        ? named('[role="dialog"]', 'Navigation')!
        : document.querySelector('main')!;
      act(() => {
        surface.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      });
      expect(named('[role="dialog"]', 'Account')).toBeNull();
      expect(focused()).toBe(trigger);
    },
  );

  it('uses the email local part for the name and initial with a stable avatar color', async () => {
    const me = { ...account, email: 'ada.lovelace@example.com' };
    const respond = ({ pathname }: { pathname: string }) =>
      pathname === '/api/auth/me' ? json(200, me) : undefined;

    await renderApp({ route: '/', respond });
    const trigger = named('nav button', 'Account: ada.lovelace')!;
    const footer = trigger.parentElement!;
    expect(named('nav button', 'Settings')).not.toBeNull();
    expect(hasText('ada.lovelace', footer)).toBe(true);
    expect(footer.outerHTML).not.toContain(me.email);

    const avatar = trigger.firstElementChild!;
    expect(avatar.textContent).toBe('A');
    expect(avatar.className).toMatch(/bg-(blue|pink|orange|green|red|violet)/);
    cleanup();

    await renderApp({ route: '/', respond });
    const restored = named('nav button', 'Account: ada.lovelace')!.firstElementChild!;
    expect(restored.className).toBe(avatar.className);
  });
});

describe('sidebar session list', () => {
  it('lists sessions by project, newest first, with their status and the open one selected', async () => {
    const elfRun = workerBySlug('elf-run');
    await renderApp({ route: `/sessions/${elfRun.summary.id}` });
    const nav = document.querySelector('nav[aria-label="Main"]')!;
    // The project-less session, then cctf-2's six newest and the open one (its oldest).
    const links = await waitFor(() => {
      const found = Array.from(nav.querySelectorAll<HTMLAnchorElement>('a[href^="/sessions/"]'));
      return found.length === 8 ? found : null;
    });
    expect(links[0]?.textContent).toContain('Liste des challenges');
    // Newest first: the last row of SPEC's table was created last.
    expect(links[1]?.textContent).toContain('(sleigh-bus)');
    expect(links.at(-1)?.textContent).toContain('(elf-run)');
    expect(links.at(-1)?.textContent).toContain('Working');
    expect(links.at(-1)?.getAttribute('aria-current')).toBe('page');
    expect(links.at(-1)?.querySelector('.shimmer')).not.toBeNull();
    const uart = links.find((link) => link.textContent.includes('toy-debug-port'));
    expect(uart?.textContent).toContain('Needs your input');
  });
});
