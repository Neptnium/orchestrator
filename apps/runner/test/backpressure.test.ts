import { randomUUID } from 'node:crypto';
import { FRAME_BUDGET_BYTES } from '@app/protocol';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { secrets } from '../src/secrets.js';
import { SessionStore, sessionsRoot } from '../src/store/session-store.js';
import { delay, expectCompleteLog, Harness, promptCommand, waitFor } from './helpers.js';

let h: Harness;

beforeEach(async () => {
  h = await Harness.create();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await h.cleanup();
});

it('F09 (rest): bounds a stalled replay and resumes an interrupted chunked event in order', async () => {
  const sessionId = randomUUID();
  h.storage.createSession(sessionId, h.sandboxId);
  const store = await SessionStore.create(sessionsRoot(h.dataDir), {
    sessionId,
    nextSeq: 2,
    session: { name: 'backlog', driver: 'fake', repoUrl: null, workdir: null },
    commandId: randomUUID(),
  });
  store.state.attached = true;
  const delta = (text: string) =>
    store.append({ type: 'assistant.delta', payload: { turnId: 't', messageId: 'm', text } });
  await delta('first');
  const bigText = 'x'.repeat(12 * FRAME_BUDGET_BYTES);
  await delta(bigText);
  for (let i = 0; i < 48; i++) await delta(`tail ${i} ${'y'.repeat(FRAME_BUDGET_BYTES / 2)}`);
  const lastSeq = store.lastSeq;
  await store.close();

  // Model a write queue that only drains when the test releases it. Still
  // send to the real fake server so it checks order and assembles chunks.
  const blocked = new WeakSet<WebSocket>();
  let sawHello = false;
  let queuedBytes = 0;
  let chunkBytes = 0;
  const descriptor = Object.getOwnPropertyDescriptor(WebSocket.prototype, 'bufferedAmount')!;
  // eslint-disable-next-line @typescript-eslint/unbound-method -- called with the socket as `this`
  const bufferedAmount = descriptor.get!;
  vi.spyOn(WebSocket.prototype, 'bufferedAmount', 'get').mockImplementation(function (
    this: WebSocket,
  ) {
    return blocked.has(this) ? queuedBytes : (bufferedAmount.call(this) as number);
  });
  // eslint-disable-next-line @typescript-eslint/unbound-method -- called with the socket as `this`
  const send = WebSocket.prototype.send;
  vi.spyOn(WebSocket.prototype, 'send').mockImplementation(function (
    this: WebSocket,
    data,
    options,
    callback,
  ) {
    if (typeof data === 'string') {
      if (!sawHello && data.startsWith('{"type":"hello"')) {
        sawHello = true;
        blocked.add(this);
      }
      if (blocked.has(this)) {
        const bytes = Buffer.byteLength(data);
        queuedBytes += bytes;
        if (data.startsWith('{"type":"event.chunk"')) chunkBytes += bytes;
      }
    }
    send.call(this, data, options, callback);
  });
  const redact = vi.spyOn(secrets, 'redactEventPayload');

  h.server.holdAcks = true;
  await h.startRunner();
  await waitFor(() => h.storage.lastContiguous(sessionId) >= 2 && chunkBytes > 0, 'first replay');
  await delay(150); // Several chances to retry while the socket stays full.
  expect(queuedBytes).toBeLessThanOrEqual(5 * FRAME_BUDGET_BYTES);
  expect(h.storage.lastContiguous(sessionId)).toBe(2);
  expect(
    redact.mock.calls.some(
      ([, payload]) =>
        typeof payload === 'object' &&
        payload !== null &&
        'text' in payload &&
        typeof payload.text === 'string' &&
        payload.text.startsWith('tail '),
    ),
  ).toBe(false);

  const firstChunkBytes = chunkBytes;
  queuedBytes = 0;
  await waitFor(() => chunkBytes > firstChunkBytes, 'replay to resume without a new event or ack');
  expect(h.storage.lastContiguous(sessionId)).toBe(2);
  h.server.holdAcks = false;
  h.server.killConnections();
  // The restarted driver reports its catalog after the seeded backlog.
  const catalog = await h.nth(sessionId, 'agent.models');
  expect(catalog.seq).toBe(lastSeq + 1);
  const events = expectCompleteLog(h.storage, sessionId);
  expect(events[2]).toMatchObject({ payload: { text: bigText } });
  expect(h.storage.duplicateReceipts).toBe(0);
});

it('F09 (rest): resumes an uncommitted tail without reading the committed log from byte zero', async () => {
  const sessionId = randomUUID();
  const acks = vi.spyOn(SessionStore.prototype, 'ack');
  await h.startRunner();
  await h.attach(sessionId);
  const committed = h.storage.lastContiguous(sessionId);
  await waitFor(() => acks.mock.calls.some(([seq]) => seq === committed), 'ack of the prefix');

  h.server.commitEvents = false;
  h.server.sendCommand(promptCommand(sessionId));
  await waitFor(
    () => h.server.received.some((event) => event.type === 'permission.requested'),
    'uncommitted tail',
  );
  expect(h.storage.lastContiguous(sessionId)).toBe(committed);

  const reads = vi.spyOn(SessionStore.prototype, 'readPage');
  h.server.commitEvents = true;
  h.server.killConnections();
  await h.nth(sessionId, 'permission.requested');
  expect(reads.mock.calls[0]?.[0]).toBeGreaterThan(0);
  expectCompleteLog(h.storage, sessionId);
  expect(h.storage.duplicateReceipts).toBe(0);
});
