// @vitest-environment jsdom
import type { Continuation, SessionEvent } from '@app/protocol';
import { act } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { named, renderApp, typeInto, waitFor } from '../../../test/app';
import { cleanup, click } from '../../../test/dom';
import { makeEvent } from '../../../test/fixtures';
import { account, fixtureId, sessionDetail, workerBySlug } from '../../../test/fixtures/v2';
import { json } from '../../../test/fixtures/v2/responses';
import { receivedHandoff, sentHandoff } from '../../../test/fixtures/v2/session/handoff/fixtures';
import { agentAccountsSample } from '../agent-accounts/fixtures';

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
      if (method === 'POST' && pathname === `${api}/transfer`) return json(202, sentHandoff);
      return undefined;
    },
  });
  await choose('Hand off to a teammate');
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
  click(named<HTMLButtonElement>('button', 'Request handoff')!);
  await waitFor(() =>
    requests.find(({ method, path }) => method === 'POST' && path === `${api}/transfer`),
  );
  expect(requests.find(({ path }) => path === `${api}/transfer`)?.body).toEqual({
    receiverId: receiver.id,
    note: 'Please run the checks.',
  });
  expect(await waitFor(() => named('button', 'Cancel handoff'))).toBeTruthy();
});

it('replaces the composer while the handoff is pending and restores it when the runner confirms', async () => {
  const writable = { ...session, canWrite: true };
  const paused = { ...session, canWrite: false, writeDeniedReason: 'handoff_pending' as const };
  const { streams } = await renderApp({
    route: source,
    streams: { [session.id]: { status: writable, events: [] } },
    respond: ({ pathname }) => (pathname === `/api${source}` ? json(200, writable) : undefined),
  });
  const composer = () => document.querySelector('textarea[placeholder="Message the agent"]');
  await waitFor(composer);
  const stream = await waitFor(() => streams.find(({ url }) => url.includes(`${source}/stream`)));
  act(() => {
    stream.send('status', paused);
  });
  await waitFor(() => named('p', 'Read-only session. Prompts are paused during the handoff.'));
  expect(composer()).toBeNull();
  act(() => {
    stream.send('status', writable);
  });
  await waitFor(composer);
  expect(named('p', 'Read-only session. Prompts are paused during the handoff.')).toBeNull();
});

it('shows the received invitation and gives the recipient a way to connect an account', async () => {
  await renderApp({
    route: source,
    mock: { agentAccounts: { ...agentAccountsSample, accounts: [] } },
    streams: { [session.id]: { status: session, events: [] } },
    respond: ({ pathname }) => {
      if (pathname === `/api${source}`) return json(200, session);
      if (pathname === `${api}/request`) return json(200, { request: receivedHandoff });
      return undefined;
    },
  });
  expect(await waitFor(() => named('section', 'Session handoff'))).toBeTruthy();
  const accept = await waitFor(() => named<HTMLButtonElement>('button', 'Accept'));
  accept.focus();
  click(accept);
  const connect = await waitFor(() => named<HTMLAnchorElement>('a', 'connect one in Settings'));
  expect(connect.closest('[role="dialog"]')?.textContent).toContain(
    'You don’t have a connected Claude Code account',
  );
  expect(connect.getAttribute('href')).toBe('/settings/agent-accounts');
  expect(named<HTMLButtonElement>('button', 'Accept handoff')?.disabled).toBe(true);
  click(named<HTMLButtonElement>('button', 'Cancel')!);
  expect(document.activeElement).toBe(named('button', 'Accept'));
});

it('allows acceptance without a connected account on a server-credentialed route', async () => {
  const { requests } = await renderApp({
    route: source,
    mock: { agentAccounts: { ...agentAccountsSample, accounts: [] } },
    streams: { [session.id]: { status: session, events: [] } },
    respond: ({ method, pathname }) => {
      if (pathname === `/api${source}`) return json(200, session);
      if (pathname === `${api}/request`)
        return json(200, { request: { ...receivedHandoff, usesServerCredentials: true } });
      if (method === 'POST' && pathname === `${api}/accept`)
        return json(202, { ...receivedHandoff, state: 'accepted' });
      return undefined;
    },
  });
  click(await waitFor(() => named<HTMLButtonElement>('button', 'Accept')));
  const submit = await waitFor(() => named<HTMLButtonElement>('button', 'Accept handoff'));
  expect(submit.disabled).toBe(false);
  expect(submit.closest('[role="dialog"]')?.textContent).toContain(
    'organization’s model connection',
  );
  click(submit);
  const call = await waitFor(() =>
    requests.find(({ method, path }) => method === 'POST' && path === `${api}/accept`),
  );
  expect(call.body).toEqual({
    handoffId: receivedHandoff.handoffId,
    driver: receivedHandoff.driver,
  });
});

it('accepts a handoff with another connected agent and keeps showing the credential barrier', async () => {
  const { requests } = await renderApp({
    route: source,
    streams: { [session.id]: { status: session, events: [] } },
    respond: ({ method, pathname }) => {
      if (pathname === `/api${source}`) return json(200, session);
      if (pathname === `${api}/request`)
        return json(200, { request: { ...receivedHandoff, driver: 'codex' } });
      if (method === 'POST' && pathname === `${api}/accept`)
        return json(202, { ...receivedHandoff, state: 'accepted' });
      return undefined;
    },
  });
  click(await waitFor(() => named<HTMLButtonElement>('button', 'Accept')));
  const choice = await waitFor(() =>
    document.querySelector<HTMLOptionElement>('[role="dialog"] option[value]:not([value=""])'),
  );
  const select = choice.closest('select')!;
  act(() => {
    select.value = choice.value;
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  click(
    await waitFor(() => {
      const accept = named<HTMLButtonElement>('button', 'Accept handoff');
      return accept?.disabled === false ? accept : undefined;
    }),
  );
  const call = await waitFor(() =>
    requests.find(({ method, path }) => method === 'POST' && path === `${api}/accept`),
  );
  expect(call.body).toEqual({
    handoffId: receivedHandoff.handoffId,
    agentAccountId: choice.value,
    driver: 'claude-code',
    model: null,
  });
  await waitFor(() => named('[role="status"]', 'Switching session accounts'));
});

it('can decline before the runner confirms its pause', async () => {
  const { requests } = await renderApp({
    route: source,
    streams: { [session.id]: { status: session, events: [] } },
    respond: ({ method, pathname }) => {
      if (pathname === `/api${source}`) return json(200, session);
      if (pathname === `${api}/request`)
        return json(200, { request: { ...receivedHandoff, paused: false } });
      if (method === 'POST' && pathname === `${api}/decline`)
        return json(202, { ...receivedHandoff, state: 'declined' });
      return undefined;
    },
  });
  const accept = await waitFor(() => named<HTMLButtonElement>('button', 'Accept'));
  expect(accept.disabled).toBe(true);
  click(named<HTMLButtonElement>('button', 'Decline')!);
  expect(
    await waitFor(() =>
      requests.find(({ method, path }) => method === 'POST' && path === `${api}/decline`),
    ),
  ).toMatchObject({ body: { handoffId: receivedHandoff.handoffId } });
});

it('shows the note on an accepted handoff in the conversation', async () => {
  const { fromUserId, fromEmail, toUserId, toEmail, handoffId, note } = receivedHandoff;
  const event = makeEvent(1, 'session.handoff', {
    action: 'accepted',
    commandId: fixtureId(92, 12),
    handoffId,
    actorId: toUserId,
    actorEmail: toEmail,
    fromUserId,
    fromEmail,
    toUserId,
    toEmail,
    note,
  });
  await renderApp({
    route: source,
    streams: { [session.id]: { status: { ...session, lastSeq: 1 }, events: [event] } },
    respond: ({ pathname }) => (pathname === `/api${source}` ? json(200, session) : undefined),
  });
  await waitFor(() =>
    document.body.textContent.includes(`${toEmail} accepted the handoff from ${fromEmail}`),
  );
  expect(document.body.textContent).toContain(note);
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
