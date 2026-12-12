import { randomUUID } from 'node:crypto';
import type { FileHandle } from 'node:fs/promises';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SessionRuntime } from '../src/session/session-runtime.js';
import { SessionStore } from '../src/store/session-store.js';
import { readBufferedEvents, testLog, waitFor } from './helpers.js';
import { type RuntimeHarness, runtimeHarness } from './runtime-harness.js';

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function newStore(): Promise<SessionStore> {
  const root = await mkdtemp(join(tmpdir(), 'orch-faults-'));
  const store = await SessionStore.create(root, {
    sessionId: randomUUID(),
    commandId: randomUUID(),
    nextSeq: 2,
    session: { name: 'faults', driver: 'fake', repoUrl: null, workdir: null },
  });
  cleanups.push(async () => {
    await store.close().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  });
  return store;
}

async function reload(store: SessionStore): Promise<SessionStore> {
  await store.close();
  const reloaded = await SessionStore.load(store.dir, testLog);
  cleanups.push(() => reloaded.close().catch(() => undefined));
  return reloaded;
}

const fileOf = (store: SessionStore) => (store as unknown as { events: FileHandle }).events;
const delta = (text: string) =>
  ({ type: 'assistant.delta', payload: { turnId: 't', messageId: 'm', text } }) as const;

async function lines(store: SessionStore): Promise<{ seq: number; text: string }[]> {
  const text = await readFile(join(store.dir, 'events.jsonl'), 'utf8');
  return text
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => {
      const event = JSON.parse(line) as { seq: number; payload: { text: string } };
      return { seq: event.seq, text: event.payload.text };
    });
}

describe('F01: an uncertain append is repaired before a seq is reused', () => {
  it('a failed datasync after a complete write leaves no orphan line', async () => {
    const store = await newStore();
    await store.append(delta('a'));
    vi.spyOn(fileOf(store), 'datasync').mockRejectedValueOnce(new Error('synthetic EIO'));
    await expect(store.append(delta('lost'))).rejects.toThrow('EIO');
    expect(store.lastSeq).toBe(2);
    // The next process (or the runner's reload) continues from a clean file.
    const reloaded = await reload(store);
    await reloaded.append(delta('b'));
    expect(await lines(reloaded)).toEqual([
      { seq: 2, text: 'a' },
      { seq: 3, text: 'b' },
    ]);
  });

  it('an append queued behind a failed one is refused, never given its seq', async () => {
    const store = await newStore();
    await store.append(delta('a'));
    vi.spyOn(fileOf(store), 'datasync').mockRejectedValueOnce(new Error('synthetic EIO'));
    // Both queued in the same tick, as a driver's back-to-back deltas are.
    const failed = store.append(delta('lost'));
    const queued = store.append(delta('queued'));
    await expect(failed).rejects.toThrow('EIO');
    await expect(queued).rejects.toThrow(/an earlier append failed/);
    expect((await readBufferedEvents(store)).map((event) => event.seq)).toEqual([2]);
    expect(await lines(store)).toEqual([{ seq: 2, text: 'a' }]);
  });

  it('a short write is detected and truncated away', async () => {
    const store = await newStore();
    const handle = fileOf(store);
    const write = handle.write.bind(handle);
    vi.spyOn(handle, 'write').mockImplementationOnce(async (buffer: unknown) => {
      const bytes = buffer as Buffer;
      const half = bytes.subarray(0, Math.floor(bytes.length / 2));
      await write(half);
      return { bytesWritten: half.length, buffer: bytes } as never;
    });
    await expect(store.append(delta('partial'))).rejects.toThrow(/short write/);
    const reloaded = await reload(store);
    await reloaded.append(delta('whole'));
    expect(await lines(reloaded)).toEqual([{ seq: 2, text: 'whole' }]);
  });

  it('refuses every later append when the file cannot be repaired', async () => {
    const store = await newStore();
    const handle = fileOf(store);
    vi.spyOn(handle, 'datasync').mockRejectedValueOnce(new Error('synthetic EIO'));
    vi.spyOn(handle, 'truncate').mockRejectedValueOnce(new Error('synthetic EROFS'));
    await expect(store.append(delta('x'))).rejects.toThrow('EIO');
    await expect(store.append(delta('y'))).rejects.toThrow(/could not be repaired/);
    expect(store.lastSeq).toBe(1);
  });
});

describe('F01: a persistence failure stops the runtime before the agent runs', () => {
  let harness: RuntimeHarness | null = null;
  let turns = 0;

  afterEach(async () => {
    await harness?.cleanup();
    harness = null;
    turns = 0;
  });

  async function start(): Promise<RuntimeHarness> {
    harness = await runtimeHarness(() => {
      turns += 1;
      return Promise.resolve({ stopReason: 'end_turn', usage: null });
    });
    return harness;
  }

  async function persistedQueue(h: RuntimeHarness): Promise<string[]> {
    const state = JSON.parse(await readFile(join(h.store.dir, 'state.json'), 'utf8')) as {
      queuedPrompts: { text: string }[];
    };
    return state.queuedPrompts.map((p) => p.text);
  }

  it('a failed turn.started write: the driver does not run, the prompt stays queued', async () => {
    const h = await start();
    const append = h.store.append.bind(h.store);
    vi.spyOn(h.store, 'append').mockImplementation((body) =>
      body.type === 'turn.started' ? Promise.reject(new Error('synthetic ENOSPC')) : append(body),
    );
    await h.prompt('first');
    await waitFor(() => h.runtime.storageFailed, 'runtime stopped');
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(turns).toBe(0);
    expect(await persistedQueue(h)).toEqual(['first']);
    const reloaded = await SessionStore.load(h.store.dir, testLog);
    cleanups.push(() => reloaded.close());
    expect(reloaded.state.queuedPrompts.map((p) => p.text)).toEqual(['first']);
  });

  it('a failed save of the dequeued prompt: the driver does not run', async () => {
    const h = await start();
    const save = h.store.save.bind(h.store);
    let saves = 0;
    vi.spyOn(h.store, 'save').mockImplementation(() => {
      // The prompt command's own save succeeds; the next one (dequeue) fails.
      saves += 1;
      return saves === 2 ? Promise.reject(new Error('synthetic ENOSPC')) : save();
    });
    await h.prompt('first');
    await waitFor(() => h.runtime.storageFailed, 'runtime stopped');
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(turns).toBe(0);
    expect(await persistedQueue(h)).toEqual(['first']);
  });

  it('a failed append during a turn aborts the turn and stops later turns', async () => {
    let aborted = false;
    harness = await runtimeHarness(async (turn) => {
      turns += 1;
      turn.emit({
        type: 'assistant.delta',
        payload: { turnId: turn.turnId, messageId: 'm', text: 'hi' },
      });
      await new Promise<void>((resolve) => {
        if (turn.signal.aborted) resolve();
        turn.signal.addEventListener('abort', () => {
          aborted = true;
          resolve();
        });
      });
      return { stopReason: 'cancelled', usage: null };
    });
    const h = harness;
    const append = h.store.append.bind(h.store);
    vi.spyOn(h.store, 'append').mockImplementation((body) =>
      body.type === 'assistant.delta' ? Promise.reject(new Error('synthetic EIO')) : append(body),
    );
    await h.prompt('first');
    await waitFor(() => h.runtime.storageFailed, 'runtime stopped');
    await waitFor(() => aborted, 'turn aborted');
    await h.prompt('second');
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(turns).toBe(1);
  });
});

describe('F01: a stopped runtime never starts or keeps a driver', () => {
  function bareRuntime(store: SessionStore, root: string) {
    let started = 0;
    let closed = 0;
    const runtime = new SessionRuntime({
      store,
      dataDir: root,
      driverOptions: { fakeSpeed: 0.001, dataDir: root },
      log: testLog,
      onEvent: () => undefined,
      driverFactory: () => ({
        id: 'fake',
        startSession: () => {
          started += 1;
          return Promise.resolve({
            runTurn: () => Promise.resolve({ stopReason: 'end_turn', usage: null }),
            close: () => {
              closed += 1;
              return Promise.resolve();
            },
          });
        },
      }),
    });
    cleanups.push(() => runtime.halt());
    return { runtime, counts: () => ({ started, closed }) };
  }

  it('a failed append while attaching: the driver is never started', async () => {
    const store = await newStore();
    vi.spyOn(store, 'append').mockRejectedValue(new Error('synthetic ENOSPC'));
    const { runtime, counts } = bareRuntime(store, store.dir);
    await runtime.start();
    await waitFor(() => runtime.storageFailed, 'runtime stopped');
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(counts().started).toBe(0);
    expect(store.state.attached).toBe(false);
  });

  it('a failed save after attaching stops the runtime and closes the driver', async () => {
    const store = await newStore();
    vi.spyOn(store, 'save').mockRejectedValue(new Error('synthetic ENOSPC'));
    const { runtime, counts } = bareRuntime(store, store.dir);
    await runtime.start();
    await waitFor(() => runtime.storageFailed, 'runtime stopped');
    await waitFor(() => counts().closed === counts().started, 'driver closed');
  });
});
