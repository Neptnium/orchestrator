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
  return document.querySelector<HTMLButtonElement>('header button[aria-haspopup="dialog"].v2-raised');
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
