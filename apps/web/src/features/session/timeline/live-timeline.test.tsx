// @vitest-environment jsdom
import type { SessionEvent } from '@app/protocol';
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { named, renderApp, settle, waitFor } from '../../../../test/app';
import { button, cleanup, click } from '../../../../test/dom';
import { makeEvent } from '../../../../test/fixtures';
import { sessionDetail, sessionEvents, workerBySlug } from '../../../../test/fixtures/v2';
import type { MockResponse } from '../../../../test/fixtures/v2/contracts';
import { error, json } from '../../../../test/fixtures/v2/responses';

const fixture = workerBySlug('santa-badge');
const session = sessionDetail(fixture);
const route = `/sessions/${session.id}`;
const events = sessionEvents(fixture);
const next = session.lastSeq + 1;
const stopPath = `/api${route}/tasks/bg-1/stop`;
const commandId = '00000004-0000-4000-8000-000000000001';

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

describe('stopping a background task', () => {
  it('disables just the requested task and waits for task.ended to remove it', async () => {
    let finish!: (response: MockResponse) => void;
    const pending = new Promise<MockResponse>((resolve) => {
      finish = resolve;
    });
    const app = await renderApp({
      route,
      respond: ({ method, pathname }) =>
        method === 'POST' && pathname === stopPath ? pending : undefined,
    });
    act(() => {
      app.streams[0]?.emit(
        makeEvent(next, 'task.started', {
          taskId: 'bg-2',
          turnId: 'turn-2',
          toolCallId: null,
          kind: 'shell',
          title: 'Second task',
          command: null,
          canStop: true,
        }),
      );
    });
    await settle();
    const [stop, otherStop] = document.querySelectorAll<HTMLButtonElement>(
      'button[aria-label="Stop task"]',
    );
    expect(stop).toBeDefined();
    expect(otherStop?.disabled).toBe(false);
    if (stop === undefined) throw new Error('No task stop button');
    click(stop);
    click(stop);
    await waitFor(() => stop.disabled);
    expect(stop.disabled).toBe(true);
    expect(otherStop?.disabled).toBe(false);
    await waitFor(() =>
      app.requests.some(({ path, method }) => path === stopPath && method === 'POST'),
    );
    click(stop);
    finish(json(202, { commandId }));
    await settle();
    expect(app.requests.filter(({ path }) => path === stopPath)).toHaveLength(1);
    expect(stop.closest('li')?.textContent).toContain('Badge simulator');

    act(() => {
      app.streams[0]?.emit(
        makeEvent(next + 1, 'task.ended', {
          taskId: 'bg-1',
          status: 'stopped',
          exitCode: null,
          summary: null,
          commandId,
        }),
      );
    });
    await settle();
    expect(stop.isConnected).toBe(false);
    expect(otherStop?.isConnected).toBe(true);
  });

  it.each([
    'Task is not running or cannot be stopped',
    'Session is stopping',
    'The runner does not support this feature',
  ])('shows the server conflict reason "%s"', async (reason) => {
    await renderApp({
      route,
      respond: ({ method, pathname }) =>
        method === 'POST' && pathname === stopPath ? error(409, 'Conflict', reason) : undefined,
    });
    const stop = button('Stop task');
    click(stop);
    await waitFor(() => stop.closest('li')?.querySelector('[role="alert"]'));
    expect(stop.closest('li')?.textContent).toContain(reason);
  });

  it('hides the action on a non-stoppable task or once the session ends', async () => {
    const app = await renderApp({
      route,
      streams: {
        [session.id]: {
          status: session,
          events: events.map((event) =>
            event.type === 'task.started'
              ? { ...event, payload: { ...event.payload, canStop: false } }
              : event,
          ),
        },
      },
    });
    expect(document.body.textContent).toContain('Badge simulator');
    expect(named('button', 'Stop task')).toBeNull();
    act(() => {
      app.streams[0]?.emit(
        makeEvent(next, 'task.started', {
          taskId: 'bg-2',
          turnId: 'turn-2',
          toolCallId: null,
          kind: 'other',
          title: 'Second task',
          command: null,
          canStop: true,
        }),
      );
    });
    await waitFor(() => named('button', 'Stop task'));
    act(() => {
      app.streams[0]?.send('status', { ...session, status: 'stopped' });
    });
    await waitFor(() => named('button', 'Stop task') === null);
    expect(document.body.textContent).toContain('Second task');
  });
});

describe('timeline announcements', () => {
  it('skips replay across batches and announces only live milestones', async () => {
    const permission = {
      turnId: 'turn-2',
      requestId: 'permission-1',
      toolCallId: null,
      title: 'Run the simulator',
      description: null,
      options: [{ optionId: 'allow', label: 'Allow', kind: 'allow_once' as const }],
    };
    const historicalRequest = makeEvent(next, 'permission.requested', permission);
    const history = { ...session, lastSeq: next };
    const app = await renderApp({
      route,
      streams: { [session.id]: { status: history, events } },
    });
    const polite = document.querySelector(
      '[aria-live="polite"][aria-label="Conversation updates"]',
    );
    const alert = document.querySelector('[role="alert"][aria-label="Permission requests"]');
    expect(polite?.textContent).toBe('');
    expect(alert?.textContent).toBe('');

    const emit = async (...batch: SessionEvent[]) => {
      act(() => {
        for (const event of batch) app.streams[0]?.emit(event);
      });
      await settle();
    };
    await emit(historicalRequest);
    expect(alert?.textContent).toBe('');

    await emit(
      makeEvent(next + 1, 'turn.completed', { turnId: 'turn-2', stopReason: 'end_turn' }),
      makeEvent(next + 2, 'turn.started', { turnId: 'turn-3' }),
    );
    expect(polite?.textContent).toBe('Assistant response complete.');

    const answer = {
      turnId: 'turn-3',
      messageId: 'answer',
      text: 'Preparing',
    };
    const delta = makeEvent(next + 3, 'assistant.delta', answer);
    act(() => {
      app.streams[0]?.send('status', { ...history, lastSeq: delta.seq });
    });
    await emit(delta);
    expect(polite?.textContent).toBe('Assistant started responding.');
    const announcement = polite?.firstChild;
    const request = makeEvent(next + 5, 'permission.requested', {
      ...permission,
      requestId: 'permission-2',
      turnId: 'turn-3',
    });
    await emit(makeEvent(next + 4, 'assistant.delta', { ...answer, text: ' the run.' }), request);
    expect(polite?.firstChild).toBe(announcement);
    expect(alert?.textContent).toBe(
      'Permission requested. Run the simulator. Choose Allow or Deny.',
    );
    const notice = alert?.firstChild;
    act(() => {
      app.streams[0]?.disconnect();
      app.streams[0]?.send('status', { ...history, lastSeq: request.seq });
    });
    await emit(historicalRequest, delta, request);
    expect(polite?.firstChild).toBe(announcement);
    expect(alert?.firstChild).toBe(notice);

    await emit(makeEvent(next + 6, 'turn.completed', { turnId: 'turn-3', stopReason: 'end_turn' }));
    expect(polite?.textContent).toBe('Assistant response complete.');
  });

  it('keeps a pending request quiet on reload', async () => {
    const waiting = workerBySlug('toy-debug-port');
    const waitingRoute = `/sessions/${waiting.summary.id}`;
    for (let mount = 0; mount < 2; mount += 1) {
      await renderApp({ route: waitingRoute });
      expect(button('Allow')).toBeDefined();
      expect(
        document.querySelector('[aria-live="polite"][aria-label="Conversation updates"]')
          ?.textContent,
      ).toBe('');
      expect(
        document.querySelector('[role="alert"][aria-label="Permission requests"]')?.textContent,
      ).toBe('');
      cleanup();
    }
  });
});
