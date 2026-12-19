// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { renderApp } from '../../../../test/app';
import { cleanup, click } from '../../../../test/dom';
import { makeEvent } from '../../../../test/fixtures';
import { json } from '../../../../test/fixtures/v2/responses';
import {
  recoveryConnectedStatus,
  recoveryOwnerStatus,
  recoverySessionId,
  recoveryTurnId,
} from './fixtures';

const route = `/sessions/${recoverySessionId}`;
const recoveryPath = `/api${route}/agent-recovery/${recoveryTurnId}`;
const band = () => document.querySelector('[data-testid="agent-recovery-band"]');
const button = (label: string) =>
  [...(band()?.querySelectorAll('button') ?? [])].find(
    (element) => element.textContent === label || element.getAttribute('aria-label') === label,
  );
const waitFor = (assertion: () => void, timeout = 1000) =>
  act(async () => vi.waitFor(assertion, { timeout }));

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  vi.unstubAllGlobals();
});

it('lets the credential owner open the existing sign-in flow', async () => {
  await renderApp({ route });
  await waitFor(() => {
    expect(button('Sign in again')).toBeDefined();
  });
  expect(button('Retry')).toBeUndefined();
  click(button('Sign in again')!);
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
    'Reconnect Claude work account',
  );
});

it('tells collaborators who to ask and dismisses only this tab', async () => {
  await renderApp({ route, mock: { recoveryState: 'collaborator' } });
  await waitFor(() => {
    expect(band()?.textContent).toContain('Ask Alex Chen to reconnect Claude work account');
  });
  expect(button('Sign in again')).toBeUndefined();
  expect(button('Retry')).toBeUndefined();
  click(button('Dismiss account recovery')!);
  expect(band()).toBeNull();
  expect(sessionStorage.getItem(`agent-recovery:${recoverySessionId}:${recoveryTurnId}`)).toBe('1');
});

it('waits for reconnection, submits once and clears when the next turn succeeds', async () => {
  let connected = false;
  const app = await renderApp({
    route,
    respond: (request) =>
      request.method === 'GET' && request.pathname === recoveryPath
        ? json(200, connected ? recoveryConnectedStatus : recoveryOwnerStatus)
        : undefined,
  });
  await waitFor(() => {
    expect(button('Sign in again')).toBeDefined();
  });
  expect(button('Retry')).toBeUndefined();
  connected = true;
  await waitFor(() => {
    expect(button('Retry')).toBeDefined();
  }, 4200);
  const retry = button('Retry')!;
  act(() => {
    retry.click();
    retry.click();
  });
  await waitFor(() => {
    expect(band()?.textContent).toContain('Retry queued');
  });
  expect(
    app.requests.filter(({ method, path }) => method === 'POST' && path === recoveryPath),
  ).toHaveLength(1);
  const stream = app.streams.find(({ url }) => url.startsWith(`/api${route}/stream`));
  expect(stream).toBeDefined();
  vi.useFakeTimers();
  try {
    await act(async () => {
      stream!.emit(makeEvent(5, 'turn.started', { turnId: 'retry-turn' }));
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(band()?.textContent).toContain('Retry queued');
    await act(async () => {
      stream!.emit(
        makeEvent(6, 'turn.completed', { turnId: 'retry-turn', stopReason: 'end_turn' }),
      );
      await vi.advanceTimersByTimeAsync(100);
    });
  } finally {
    vi.useRealTimers();
  }
  expect(band()).toBeNull();
});
