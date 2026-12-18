// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { named, renderApp, waitFor } from './app';
import { cleanup, click } from './dom';
import { sharedSessionPath } from './fixtures/v2/session/people';

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

it('shows a read-only reason with no prompt, stop, or invitation controls', async () => {
  localStorage.setItem('shell.sidePanelOpen', 'true');
  localStorage.setItem('shell.sidePanelTab', '"info"');
  await renderApp({ route: sharedSessionPath('viewer') });
  await waitFor(() =>
    document.body.textContent.includes(
      'Only the owner and invited people can write in this session',
    ),
  );
  expect(named('button', 'Send')).toBeNull();
  expect(named('button', 'Stop session')).toBeNull();
  expect(named('button', 'Invite')).toBeNull();
  expect(document.querySelector('main textarea')).toBeNull();
});

it('identifies authored prompts and offers project readers in the invite picker', async () => {
  localStorage.setItem('shell.sidePanelOpen', 'true');
  localStorage.setItem('shell.sidePanelTab', '"info"');
  await renderApp({ route: sharedSessionPath('owner') });
  await waitFor(() => document.querySelector('main [title="Sam Rivera"]') !== null);
  const sender = document.querySelector('main [title="Sam Rivera"]');
  expect(sender?.closest('li')?.querySelector('[aria-hidden="true"]')).not.toBeNull();
  const invite = await waitFor(() => named('button', 'Invite'));
  click(invite);
  await waitFor(() => named('button', 'Invite Alex Morgan') !== null);
  expect(document.querySelector('input[aria-label="Search project members"]')).not.toBeNull();
});
