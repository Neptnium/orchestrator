// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { hasText, named, renderApp, typeInto, waitFor } from '../../../../test/app';
import { cleanup, click, press } from '../../../../test/dom';
import { json } from '../../../../test/fixtures/v2/responses';
import {
  presenceSessionPath,
  sessionPresenceFixture,
  type PresenceScenario,
} from '../../../../test/fixtures/v2/session/presence/data';

const base = `/api${presenceSessionPath}`;

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

function draft() {
  return document.querySelector<HTMLTextAreaElement>('textarea');
}

it('shows the writer beside the session title on desktop and phone, and refetches on a signal', async () => {
  let scenario: PresenceScenario = 'held';
  const page = await renderApp({
    route: presenceSessionPath,
    mock: { sessionPresence: 'held' },
    respond: ({ method, pathname }) =>
      method === 'GET' && pathname === `${base}/presence`
        ? json(200, sessionPresenceFixture(scenario))
        : undefined,
  });
  const stack = () => document.querySelector('[aria-label="Session viewers"]');
  await waitFor(() => stack()?.querySelector('[title="Alex, writing"]'));
  expect(stack()?.textContent).toContain('Charlie');
  expect(await waitFor(() => draft()?.readOnly)).toBe(true);
  expect(hasText('Alex is writing…')).toBe(true);
  expect(named('button', 'Take over')).toBeNull();

  page.resize(390);
  await waitFor(() => stack()?.querySelector('[title="Alex, writing"]'));
  expect(document.querySelectorAll('[aria-label="Session viewers"]')).toHaveLength(1);
  scenario = 'expired';
  page.eventStreams[`${base}/presence/stream`]!.send('refresh', {});
  await waitFor(() => named('button', 'Take over'));
  expect(draft()?.readOnly).toBe(false);
  expect(stack()?.querySelector('[title="Alex, writing"]')).toBeNull();
});

it('makes the composer read-only under another writer and unlocks it after takeover', async () => {
  const { requests } = await renderApp({
    route: presenceSessionPath,
    mock: { sessionPresence: 'takeover' },
  });
  const takeOver = await waitFor(() => named<HTMLButtonElement>('button', 'Take over'));
  expect(draft()?.readOnly).toBe(true);
  expect(document.querySelector<HTMLButtonElement>('button[aria-label^="Model:"]')?.disabled).toBe(
    true,
  );
  click(takeOver);
  await waitFor(() => hasText('You are writing…'));
  expect(draft()?.readOnly).toBe(false);
  expect(requests.some(({ method, path }) => method === 'POST' && path.endsWith('/takeover'))).toBe(
    true,
  );
});

it('acquires on typing, releases on clear and send, and leaves on navigation', async () => {
  const { requests, router, eventStreams } = await renderApp({
    route: presenceSessionPath,
    mock: { sessionPresence: 'available' },
  });
  await waitFor(() =>
    requests.find(({ method, path }) => method === 'PUT' && path.startsWith(`${base}/presence/`)),
  );
  const field = await waitFor(draft);
  const claims = () =>
    requests.filter(
      ({ method, path }) => method === 'PUT' && path.startsWith(`${base}/composer-lease/`),
    );
  const releases = () =>
    requests.filter(
      ({ method, path }) => method === 'DELETE' && path.startsWith(`${base}/composer-lease/`),
    );
  expect(claims()).toHaveLength(0);
  typeInto(field, 'Draft');
  await waitFor(() => hasText('You are writing…'));
  expect(claims()).toHaveLength(1);
  typeInto(field, 'Draft continues');
  expect(claims()).toHaveLength(1);
  typeInto(field, '');
  await waitFor(() => releases().length === 1);

  typeInto(field, 'Send this');
  await waitFor(() => claims().length === 2);
  press(field, 'Enter');
  await waitFor(() =>
    requests.find(({ method, path }) => method === 'POST' && path === `${base}/prompts`),
  );
  await waitFor(() => releases().length === 2);
  await act(async () => {
    await router.navigate({ to: '/' });
  });
  expect(
    requests.some(
      ({ method, path }) => method === 'DELETE' && path.startsWith(`${base}/presence/`),
    ),
  ).toBe(true);
  expect(eventStreams[`${base}/presence/stream`]?.closed()).toBe(true);
});
