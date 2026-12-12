import { rm } from 'node:fs/promises';
import type { EventsPage, SessionDetail } from '@app/protocol';
import { expect, it } from 'vitest';
import {
  ApiClient,
  createTestDatabase,
  FakeRunner,
  SseReader,
  StubSandboxProvider,
  startTestServer,
  testConfig,
  waitFor,
  waitForSandboxStart,
} from './harness.js';

it('pages history by bytes and replays it over SSE alongside the pull request snapshot', async () => {
  const database = await createTestDatabase();
  const config = testConfig(database.url, { ORCH_SESSION_HISTORY_PAGE_MAX_BYTES: '1024' });
  const provider = new StubSandboxProvider();
  const server = await startTestServer(config, provider);
  const api = new ApiClient(server.url);
  const stream = new SseReader();
  let runner: FakeRunner | undefined;
  try {
    await api.login();
    const session = await api.json<SessionDetail>('POST', '/api/sessions', { name: 'History' });
    const sandboxId = session.sandboxId ?? '';
    await waitForSandboxStart(api, session.id);
    runner = new FakeRunner(server.url, sandboxId, provider.tokenOf(sandboxId));
    await runner.connect();
    await runner.nextCommand('session.attach');
    const [first, second, small, oversized, last] = await runner.emit(
      session.id,
      2,
      ['é'.repeat(250), 'é'.repeat(250), 'small', 'é'.repeat(600), 'last'].map((text) => ({
        type: 'assistant.delta',
        payload: { turnId: 't', messageId: 'm', text },
      })),
    );
    const path = `/api/sessions/${session.id}`;
    const page = (after: number, limit = 1000) =>
      api.json<EventsPage>('GET', `${path}/events?after=${String(after)}&limit=${String(limit)}`);

    expect(await page(1)).toEqual({ events: [first], nextAfter: 2, hasMore: true });
    expect(await page(2, 1)).toEqual({ events: [second], nextAfter: 3, hasMore: true });
    expect(await page(2)).toEqual({ events: [second, small], nextAfter: 4, hasMore: true });
    const omitted = await page(4);
    expect(omitted).toEqual({
      events: [
        {
          seq: 5,
          ts: oversized?.ts,
          type: 'agent.error',
          payload: {
            turnId: null,
            code: 'history_event_too_large',
            message: 'A stored event was omitted because it exceeds the history page byte limit.',
            fatal: false,
          },
        },
      ],
      nextAfter: 5,
      hasMore: true,
    });
    expect(await page(5)).toEqual({ events: [last], nextAfter: 6, hasMore: false });
    expect(await page(6)).toEqual({ events: [], nextAfter: 6, hasMore: false });

    await stream.open(`${server.url}${path}/stream`, api.cookieHeader, 1);
    await waitFor(
      () => (stream.events.at(-1)?.seq === 6 ? true : undefined),
      'full history replay',
      2500,
    );
    expect(stream.pullRequests).toEqual([null]);
    expect(stream.events).toEqual([first, second, small, ...omitted.events, last]);
  } finally {
    await stream.close();
    await runner?.close();
    await server.close();
    await database.drop();
    await rm(config.blob.dir, { recursive: true, force: true });
  }
});
