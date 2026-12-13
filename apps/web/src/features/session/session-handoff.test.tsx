// @vitest-environment jsdom
import type { Continuation, SessionEvent } from '@app/protocol';
import { act } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { named, renderApp, typeInto, waitFor } from '../../../test/app';
import { cleanup, click } from '../../../test/dom';
import { makeEvent } from '../../../test/fixtures';
import { account, fixtureId, sessionDetail, workerBySlug } from '../../../test/fixtures/v2';
import { json } from '../../../test/fixtures/v2/responses';

const fixture = workerBySlug('elf-run');
const session = { ...sessionDetail(fixture), status: 'ready' as const, ownerId: account.id };
const source = `/sessions/${session.id}`;
const api = `/api${source}/handoff`;
const receiver = { id: fixtureId(92, 1), email: 'teammate@example.test' };
const successor = fixtureId(92, 2);

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

async function choose(label: string): Promise<void> {
  click(await waitFor(() => named<HTMLButtonElement>('button', 'Session actions')));
  click(await waitFor(() => named('[role="menuitem"]', 'Hand off')));
  click(await waitFor(() => named<HTMLButtonElement>('button', label)));
}

it('shows only server-eligible teammates and submits the selected receiver with an optional note', async () => {
  const { requests } = await renderApp({
    route: source,
    streams: { [session.id]: { status: session, events: [] } },
    respond: ({ method, pathname }) => {
      if (pathname === `/api${source}`) return json(200, session);
      if (method === 'GET' && pathname === `${api}/receivers`) return json(200, [receiver]);
      if (method === 'POST' && pathname === `${api}/transfer`)
        return json(202, { commandId: fixtureId(92, 3) });
      return undefined;
    },
  });
  await choose('Transfer to a teammate');
  const select = await waitFor(() =>
    named<HTMLOptionElement>('option', receiver.email)?.closest('select'),
  );
  expect(Array.from(select.options, ({ value }) => value)).toEqual(['', receiver.id]);
  act(() => {
    select.value = receiver.id;
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  typeInto(
    document.querySelector<HTMLTextAreaElement>('[role="dialog"] textarea')!,
    'Please run the checks.',
  );
  click(named<HTMLButtonElement>('button', 'Transfer session')!);
  await waitFor(() =>
    requests.find(({ method, path }) => method === 'POST' && path === `${api}/transfer`),
  );
  expect(requests.find(({ path }) => path === `${api}/transfer`)?.body).toEqual({
    receiverId: receiver.id,
    note: 'Please run the checks.',
  });
});

it('requests a draft, submits the edited handoff note, and links to the successor', async () => {
  const draft: Continuation = {
    id: fixtureId(92, 4),
    status: 'draft',
    note: 'Generated note',
    error: null,
    successorId: null,
  };
  let saved: Continuation | null = null;
  const { requests } = await renderApp({
    route: source,
    streams: { [session.id]: { status: session, events: [] } },
    respond: ({ method, pathname }) => {
      if (pathname === `/api${source}`) return json(200, session);
      if (pathname === `${api}/continuation`) {
        if (method === 'POST') saved = draft;
        return json(method === 'POST' ? 202 : 200, saved);
      }
      if (method === 'POST' && pathname === `${api}/continuation/start`) {
        saved = { ...draft, status: 'starting', successorId: successor };
        return json(202, saved);
      }
      return undefined;
    },
  });
  await choose('Continue in a new session');
  click(await waitFor(() => named<HTMLButtonElement>('button', 'Request handoff note')));
  const editor = await waitFor(() =>
    document.querySelector<HTMLTextAreaElement>('[role="dialog"] textarea'),
  );
  expect(editor.value).toBe('Generated note');
  typeInto(editor, 'Edited note');
  click(named<HTMLButtonElement>('button', 'Start new session')!);
  const link = await waitFor(() => named<HTMLAnchorElement>('a', 'Open new session'));
  expect(link.getAttribute('href')).toBe(`/sessions/${successor}`);
  expect(requests.find(({ path }) => path === `${api}/continuation/start`)?.body).toMatchObject({
    draftId: draft.id,
    note: 'Edited note',
    driver: session.driver,
    model: session.model,
  });
});

it('renders navigation for continuation events in the timeline', async () => {
  const previous = fixtureId(92, 5);
  const events: SessionEvent[] = [
    makeEvent(1, 'session.continued_from', { sessionId: previous }),
    makeEvent(2, 'session.continued_in', { sessionId: successor }),
  ];
  await renderApp({
    route: source,
    streams: { [session.id]: { status: { ...session, lastSeq: 2 }, events } },
    respond: ({ pathname }) => (pathname === `/api${source}` ? json(200, session) : undefined),
  });
  expect(
    (
      await waitFor(() => named<HTMLAnchorElement>('a', 'Continued from previous session'))
    ).getAttribute('href'),
  ).toBe(`/sessions/${previous}`);
  expect(
    (await waitFor(() => named<HTMLAnchorElement>('a', 'Continued in new session'))).getAttribute(
      'href',
    ),
  ).toBe(`/sessions/${successor}`);
});
