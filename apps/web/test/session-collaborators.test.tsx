// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { named, renderApp, waitFor } from './app';
import { cleanup, click } from './dom';
import { makeEvent } from './fixtures';
import { fixtureId } from './fixtures/v2/shared/ids';
import { sharedSessionPath, sharedSessionStreams } from './fixtures/v2/session/people';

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
  const streams = sharedSessionStreams();
  const session = Object.values(streams).find(({ status }) => status.canWrite)?.status;
  if (session?.people === undefined) throw new Error('Missing shared session fixture');
  const app = await renderApp({ route: sharedSessionPath('owner'), streams });
  const collaboratorMessage = await waitFor(() => named('main article', 'Sam Rivera'));
  expect(collaboratorMessage.classList.contains('items-start')).toBe(true);
  expect(collaboratorMessage.querySelector('[title="Sam Rivera"]')).not.toBeNull();
  expect(collaboratorMessage.textContent).not.toContain('You:');

  const commandId = fixtureId(92, 40);
  act(() => {
    app.streams[0]?.emit(
      makeEvent(session.lastSeq + 1, 'user.message', {
        commandId,
        authorId: session.people?.owner.id,
        text: 'My next prompt',
      }),
    );
    app.streams[0]?.emit(
      makeEvent(session.lastSeq + 2, 'turn.started', { commandId, turnId: 'owner-next' }),
    );
  });
  const ownerMessage = await waitFor(() => named('main article', 'Jamie Chen'));
  expect(ownerMessage.classList.contains('items-end')).toBe(true);
  expect(ownerMessage.textContent).toContain('My next prompt');
  const invite = await waitFor(() => named('button', 'Invite'));
  click(invite);
  await waitFor(() => named('button', 'Invite Alex Morgan') !== null);
  expect(document.querySelector('input[aria-label="Search project members"]')).not.toBeNull();
});
