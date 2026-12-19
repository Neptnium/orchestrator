// @vitest-environment jsdom
import { killSwitchPath } from '@app/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { field, hasText, renderApp, typeInto, waitFor } from '../../../test/app';
import { button, cleanup, click } from '../../../test/dom';
import { account } from '../../../test/fixtures/v2/auth/account';
import {
  killSwitchMember,
  killSwitchOrganizationId,
  killSwitchOwner,
} from '../../../test/fixtures/v2/kill-switch/fixtures';
import { error } from '../../../test/fixtures/v2/responses';

const path = killSwitchPath(killSwitchOrganizationId);

afterEach(() => {
  cleanup();
  localStorage.clear();
  sessionStorage.clear();
  vi.unstubAllGlobals();
});

/**
 * The top bar's kill switch button, if shown.
 * @returns The button.
 */
function killSwitchButton(): HTMLButtonElement | null {
  return document.querySelector<HTMLButtonElement>(
    'header button[aria-haspopup="dialog"].v2-raised',
  );
}

describe('kill switch button', () => {
  it('engages the switch after the organization name is typed', async () => {
    const app = await renderApp({ route: '/', mock: { organizationAccount: killSwitchOwner } });
    await waitFor(() => killSwitchButton());
    click(button('Kill switch'));
    await waitFor(() => hasText('This interrupts 7 running turns, suspends 5 sandboxes'));
    const confirm = button('Stop all agents');
    expect(confirm.disabled).toBe(true);
    typeInto(field('Type Platform Studio to confirm')!, 'Platform');
    expect(button('Stop all agents').disabled).toBe(true);
    typeInto(field('Type Platform Studio to confirm')!, 'Platform Studio');
    typeInto(field('Reason (optional)')!, '  Rotating a leaked key  ');
    click(button('Stop all agents'));
    await waitFor(() => !hasText('Stop all agents?'));
    expect(app.requests.find((r) => r.method === 'POST' && r.path === path)?.body).toEqual({
      confirmName: 'Platform Studio',
      reason: 'Rotating a leaked key',
    });
    // Engaged: the button gives way to the banner's "Resume agents".
    await waitFor(() => killSwitchButton() === null);
  });

  it('closes on Cancel without engaging and returns focus to the button', async () => {
    const app = await renderApp({ route: '/', mock: { organizationAccount: killSwitchOwner } });
    await waitFor(() => killSwitchButton());
    click(button('Kill switch'));
    await waitFor(() => hasText('Stop all agents?'));
    click(button('Cancel'));
    await waitFor(() => !hasText('Stop all agents?'));
    expect(app.requests.some((r) => r.method === 'POST' && r.path === path)).toBe(false);
    await waitFor(() => document.activeElement === killSwitchButton());
  });

  it('still lets an admin engage when the counts fail to load', async () => {
    await renderApp({
      route: '/',
      mock: { organizationAccount: killSwitchOwner, killSwitchImpact: 'error' },
    });
    await waitFor(() => killSwitchButton());
    click(button('Kill switch'));
    await waitFor(() => hasText('Running work could not be counted.'));
    typeInto(field('Type Platform Studio to confirm')!, 'Platform Studio');
    expect(button('Stop all agents').disabled).toBe(false);
  });

  it('shows the server refusal in the dialog', async () => {
    await renderApp({
      route: '/',
      mock: { organizationAccount: killSwitchOwner },
      respond: ({ method, pathname }) =>
        method === 'POST' && pathname === path
          ? error(400, 'Bad Request', 'The organization name does not match')
          : undefined,
    });
    await waitFor(() => killSwitchButton());
    click(button('Kill switch'));
    typeInto(field('Type Platform Studio to confirm')!, 'Platform Studio');
    click(button('Stop all agents'));
    await waitFor(() => hasText('The organization name does not match'));
    expect(hasText('Stop all agents?')).toBe(true);
  });

  it('is an icon button with a name on phones', async () => {
    await renderApp({
      route: '/',
      mobile: true,
      mock: { organizationAccount: killSwitchOwner },
    });
    const control = await waitFor(() => killSwitchButton());
    expect(control.getAttribute('aria-label')).toBe('Kill switch');
    expect(control.textContent).toBe('');
  });

  it('is hidden from members and outside any organization', async () => {
    const member = await renderApp({ route: '/', mock: { organizationAccount: killSwitchMember } });
    await waitFor(() => member.requests.some((r) => r.path === path));
    expect(killSwitchButton()).toBeNull();
    cleanup();
    vi.unstubAllGlobals();
    const none = await renderApp({ route: '/', mock: { organizationAccount: account } });
    await waitFor(() => none.requests.some((r) => r.path === '/api/auth/me'));
    expect(killSwitchButton()).toBeNull();
    expect(none.requests.some((r) => r.path.endsWith('/kill-switch'))).toBe(false);
  });
});

/**
 * The kill switch banner, if shown.
 * @returns The banner.
 */
function banner(): HTMLElement | null {
  return document.querySelector<HTMLElement>('section[aria-label="Agents stopped"]');
}

describe('kill switch banner', () => {
  it('tells members who stopped the agents, since when and why, without controls', async () => {
    await renderApp({
      route: '/',
      mock: { organizationAccount: killSwitchMember, killSwitch: 'engaged' },
    });
    const shown = await waitFor(() => banner());
    expect(shown.textContent).toContain('All agents are stopped by Ada Lovelace since');
    expect(shown.textContent).toContain('A deploy key leaked in a public log: rotating it.');
    expect(shown.querySelector('button')).toBeNull();
    expect(killSwitchButton()).toBeNull();
  });

  it('lets an owner resume agents after confirming, then hides itself', async () => {
    const app = await renderApp({
      route: '/',
      mock: { organizationAccount: killSwitchOwner, killSwitch: 'engaged' },
    });
    await waitFor(() => banner());
    click(button('Resume agents'));
    await waitFor(() => hasText('Nothing restarts on its own'));
    const confirm = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).filter(
      (candidate) => candidate.textContent === 'Resume agents',
    );
    click(confirm[confirm.length - 1]!);
    await waitFor(() => banner() === null);
    expect(app.requests.some((r) => r.method === 'DELETE' && r.path === path)).toBe(true);
    // Lifted: the button is back for the next emergency.
    await waitFor(() => killSwitchButton());
  });

  it('says work is still being stopped while the server settles', async () => {
    await renderApp({
      route: '/',
      mock: { organizationAccount: killSwitchMember, killSwitch: 'settling' },
    });
    await waitFor(() => banner());
    expect(hasText('Stopping running work…')).toBe(true);
  });

  it('wraps a long reason and a long name on phones, with a full-width resume button', async () => {
    await renderApp({
      route: '/',
      mobile: true,
      mock: { organizationAccount: killSwitchOwner, killSwitch: 'long' },
    });
    const shown = await waitFor(() => banner());
    expect(shown.textContent).toContain('Ada Lovelace, Platform Engineering Lead');
    expect(button('Resume agents').className).toContain('w-full');
  });

  it('keeps the kill switch available to admins when its state cannot be read', async () => {
    await renderApp({
      route: '/',
      mock: { organizationAccount: killSwitchOwner, killSwitch: 'error' },
    });
    await waitFor(() => killSwitchButton(), 8000);
    expect(banner()).toBeNull();
  });
});
