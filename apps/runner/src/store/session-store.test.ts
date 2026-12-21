import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setupProgress, type EventBody } from '@app/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readBufferedEvents } from '../../test/helpers.js';
import { createLogger } from '../log.js';
import {
  EVENTS_FILE,
  LostSessionBufferError,
  SessionStore,
  sessionsRoot,
  STATE_FILE,
} from './session-store.js';

const log = createLogger('silent');
let dataDir: string;
let root: string;

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'orch-store-test-'));
  root = sessionsRoot(dataDir);
});

afterEach(async () => {
  await rm(dataDir, { recursive: true, force: true });
});

const delta = (text: string): EventBody => ({
  type: 'assistant.delta',
  payload: { turnId: 't-1', messageId: 'm-1', text },
});

async function newStore(nextSeq = 2, maxLogBytes?: number): Promise<SessionStore> {
  const init = {
    sessionId: randomUUID(),
    nextSeq,
    session: { name: 'demo', driver: 'fake' as const, repoUrl: null, workdir: null },
    commandId: randomUUID(),
    maxLogBytes,
  };
  return SessionStore.create(root, init);
}

describe('SessionStore', () => {
  it('numbers events from nextSeq, appends them as JSON lines with a timestamp', async () => {
    const store = await newStore(5);
    const first = await store.append(delta('a'));
    const second = await store.append(delta('b'));
    expect([first.seq, second.seq]).toEqual([5, 6]);
    expect(Number.isNaN(Date.parse(first.ts))).toBe(false);
    expect(store.lastSeq).toBe(6);
    await store.close();

    const lines = (await readFile(join(store.dir, EVENTS_FILE), 'utf8')).trim().split('\n');
    expect(lines.map((line) => (JSON.parse(line) as { seq: number }).seq)).toEqual([5, 6]);
  });

  it('replays only events after a cumulative ack', async () => {
    const store = await newStore();
    for (const text of ['a', 'b', 'c']) await store.append(delta(text));
    expect((await readBufferedEvents(store)).map((event) => event.seq)).toEqual([2, 3, 4]);
    expect(store.ack(3)).toBe(true);
    expect(store.ack(2)).toBe(false);
    expect((await readBufferedEvents(store)).map((event) => event.seq)).toEqual([4]);
    expect(store.ack(99)).toBe(true); // clamped to the last seq
    expect(store.state.ackedSeq).toBe(4);
    await store.close();
  });

  it('uses the newest page covered by the ack while later pages are in flight', async () => {
    const store = await newStore();
    try {
      const offsets = [];
      for (let index = 0; index < 70; index++) {
        const event = await store.append(delta(String(index)));
        offsets.push(store.logEnd);
        store.rememberReplayOffset(event.seq, store.logEnd);
      }

      store.ack(2);
      expect(store.replayOffset(2)).toBe(offsets[0]);
      store.ack(70);
      expect(store.replayOffset(70)).toBe(offsets[68]);
      expect((await readBufferedEvents(store)).map((event) => event.seq)).toEqual([71]);

      await store.rewindAck(68);
      expect((await readBufferedEvents(store)).map((event) => event.seq)).toEqual([69, 70, 71]);
    } finally {
      await store.close();
    }
  });

  it('reloads nextSeq, ackedSeq and unacked events after a restart', async () => {
    const store = await newStore();
    for (const text of ['a', 'b', 'c']) await store.append(delta(text));
    store.ack(2);
    await store.close();

    const [loaded] = await SessionStore.loadAll(root, log);
    expect(loaded).toBeDefined();
    expect(loaded!.lastSeq).toBe(4);
    expect(loaded!.state.ackedSeq).toBe(2);
    expect((await readBufferedEvents(loaded!)).map((event) => event.seq)).toEqual([3, 4]);
    expect((await loaded!.append(delta('d'))).seq).toBe(5);
    await loaded!.close();
  });

  it('keeps the agent options across a restart, and loads older state without them', async () => {
    const options = await SessionStore.create(root, {
      sessionId: randomUUID(),
      nextSeq: 2,
      session: {
        name: 'demo',
        driver: 'claude-code' as const,
        repoUrl: null,
        workdir: null,
        agentOptions: { fastMode: true, autoCompactWindow: '500k' as const },
      },
      commandId: randomUUID(),
    });
    await options.close();
    const older = await newStore();
    await older.close();
    const loaded = await SessionStore.loadAll(root, log);
    const byId = new Map(loaded.map((store) => [store.state.sessionId, store]));
    expect(byId.get(options.state.sessionId)?.state.session.agentOptions).toEqual({
      fastMode: true,
      autoCompactWindow: '500k',
    });
    expect(byId.get(older.state.sessionId)?.state.session.agentOptions).toBeUndefined();
    for (const store of loaded) await store.close();
  });

  it('trusts the event log over a stale state.json for nextSeq', async () => {
    const store = await newStore();
    await store.save();
    for (const text of ['a', 'b']) await store.append(delta(text));
    // Simulate a crash: state.json still says nextSeq 2, the log holds seq 2 and 3.
    const stale = JSON.parse(await readFile(join(store.dir, STATE_FILE), 'utf8')) as {
      nextSeq: number;
    };
    expect(stale.nextSeq).toBe(2);
    const loaded = await SessionStore.load(store.dir, log);
    expect(loaded.lastSeq).toBe(3);
    await loaded.close();
    await store.close();
  });

  it('truncates a partial last line left by a crash during an append', async () => {
    const store = await newStore();
    await store.append(delta('a'));
    await store.close();
    await appendFile(join(store.dir, EVENTS_FILE), '{"seq":3,"type":"assist');

    const loaded = await SessionStore.load(store.dir, log);
    expect(loaded.lastSeq).toBe(2);
    expect((await loaded.append(delta('b'))).seq).toBe(3);
    await loaded.close();
    const again = await SessionStore.load(store.dir, log);
    expect((await readBufferedEvents(again)).map((event) => event.seq)).toEqual([2, 3]);
    await again.close();
  });

  it('F12: removes only confirmed receipts and persists their removal', async () => {
    const store = await newStore();
    const settled = randomUUID();
    const pending = randomUUID();
    const write = store.recordCommand(settled);
    expect(store.hasCommand(settled)).toBe(false);
    await Promise.all([write, store.recordCommand(pending)]);
    await store.settleCommands([settled, randomUUID()]);
    expect(store.hasCommand(settled)).toBe(false);
    expect(store.hasCommand(pending)).toBe(true);
    await store.close({ save: false });

    const loaded = await SessionStore.load(store.dir, log);
    try {
      expect(loaded.hasCommand(settled)).toBe(false);
      expect(loaded.hasCommand(pending)).toBe(true);
    } finally {
      await loaded.close();
    }
  });

  it('F12: retains unsettled command receipts across a long backlog and a restart', async () => {
    const store = await newStore();
    const first = randomUUID();
    await store.recordCommand(first);
    await Promise.all(Array.from({ length: 1_005 }, () => store.recordCommand(randomUUID())));
    await store.close({ save: false });

    const loaded = await SessionStore.load(store.dir, log);
    try {
      expect(loaded.hasCommand(first)).toBe(true);
    } finally {
      await loaded.close();
    }
  });

  it('F12: does not publish a receipt when its state write fails', async () => {
    const store = await newStore();
    const commandId = randomUUID();
    const blockedStateWrite = join(store.dir, `${STATE_FILE}.tmp`);
    await mkdir(blockedStateWrite);
    try {
      await expect(store.recordCommand(commandId)).rejects.toThrow();
      expect(store.hasCommand(commandId)).toBe(false);
    } finally {
      await store.close({ save: false });
      await rm(blockedStateWrite, { recursive: true, force: true });
    }

    const loaded = await SessionStore.load(store.dir, log);
    try {
      expect(loaded.hasCommand(commandId)).toBe(false);
    } finally {
      await loaded.close();
    }
  });

  it('recovers composer metadata from acknowledged history after receipt settlement', async () => {
    const store = await newStore();
    const promptId = randomUUID();
    const configId = randomUUID();
    const catalog = { driver: 'fake' as const, models: [], currentModelId: null };
    await store.recordCommand(promptId);
    await store.append({ type: 'user.message', payload: { commandId: promptId, text: 'queued' } });
    await store.append({
      type: 'prompt.cancelled',
      payload: { commandId: promptId, reason: 'user' },
    });
    await store.append({
      type: 'session.configured',
      payload: { commandId: configId, model: null, effort: null, approvalMode: 'auto' },
    });
    await store.append({ type: 'agent.models', payload: catalog });
    store.ack(store.lastSeq);
    await store.settleCommands([promptId]);
    expect(store.state.processedCommandIds).not.toContain(promptId);
    expect(store.hasCommand(promptId)).toBe(true);
    await store.close();

    const loaded = await SessionStore.load(store.dir, log);
    try {
      expect(await readBufferedEvents(loaded)).toEqual([]);
      expect(loaded.hasCommand(promptId)).toBe(true);
      expect(loaded.recovered.cancelledPromptIds.has(promptId)).toBe(true);
      expect(loaded.recovered.configuredCommandIds.has(configId)).toBe(true);
      expect(loaded.recovered.lastModelReport).toEqual(catalog);
    } finally {
      await loaded.close();
    }
  });

  it('F21: keeps composer recovery metadata when its events are compacted', async () => {
    const store = await newStore(2, 1024);
    const promptId = randomUUID();
    const finishedId = randomUUID();
    const configId = randomUUID();
    const configured = {
      type: 'session.configured',
      payload: { commandId: configId, model: null, effort: null, approvalMode: 'auto' },
    } as const;
    const catalog = { driver: 'fake' as const, models: [], currentModelId: null };
    try {
      store.state.queuedPrompts.push({ commandId: promptId, text: 'queued' });
      store.state.pendingComposerEvent = configured;
      await store.append({
        type: 'user.message',
        payload: { commandId: promptId, text: 'queued' },
      });
      await store.append({
        type: 'user.message',
        payload: { commandId: finishedId, text: 'done' },
      });
      await store.append({
        type: 'prompt.cancelled',
        payload: { commandId: promptId, reason: 'user' },
      });
      await store.append(configured);
      await store.append({ type: 'agent.models', payload: catalog });
      const last = store.lastSeq;
      store.ack(last);
      await store.append(delta('x'.repeat(650)));
      expect(store.state.checkpoint?.throughSeq).toBe(last);
    } finally {
      await store.close();
    }

    const loaded = await SessionStore.load(store.dir, log);
    try {
      expect(loaded.hasCommand(finishedId)).toBe(true);
      expect(loaded.recovered.cancelledPromptIds.has(promptId)).toBe(true);
      expect(loaded.recovered.configuredCommandIds.has(configId)).toBe(true);
      expect(loaded.recovered.lastModelReport).toEqual(catalog);
    } finally {
      await loaded.close();
    }
  });

  it('keeps task and usage recovery metadata when the events are compacted', async () => {
    const store = await newStore(2, 1024);
    const commandId = randomUUID();
    const usage = { driver: 'fake' as const, accountLabel: 'Example', planLabel: null, meters: [] };
    try {
      const task = {
        turnId: 't-1',
        toolCallId: null,
        kind: 'shell' as const,
        title: 'Watch',
        command: null,
        canStop: true,
      };
      await store.append({ type: 'task.started', payload: { ...task, taskId: 'live' } });
      await store.append({ type: 'task.started', payload: { ...task, taskId: 'stopped' } });
      await store.append({
        type: 'task.ended',
        payload: { taskId: 'stopped', status: 'stopped', exitCode: null, summary: null, commandId },
      });
      await store.append({ type: 'usage.updated', payload: usage });
      const last = store.lastSeq;
      store.ack(last);
      await store.append(delta('x'.repeat(650)));
      expect(store.state.checkpoint?.throughSeq).toBe(last);
    } finally {
      await store.close();
    }

    const loaded = await SessionStore.load(store.dir, log);
    try {
      expect(loaded.recovered.openTaskIds).toEqual(new Set(['live']));
      expect(loaded.hasCommand(commandId)).toBe(true);
      expect(loaded.recovered.lastUsage).toEqual(usage);
    } finally {
      await loaded.close();
    }
  });

  it('writes state.json atomically, leaving no temporary file', async () => {
    const store = await newStore();
    store.state.queuedPrompts.push({ commandId: randomUUID(), text: 'hi' });
    await Promise.all([store.save(), store.save(), store.recordCommand(randomUUID())]);
    expect(await readdir(store.dir)).toEqual(expect.arrayContaining([EVENTS_FILE, STATE_FILE]));
    expect((await readdir(store.dir)).some((name) => name.endsWith('.tmp'))).toBe(false);
    const saved = JSON.parse(await readFile(join(store.dir, STATE_FILE), 'utf8')) as {
      queuedPrompts: unknown[];
    };
    expect(saved.queuedPrompts).toHaveLength(1);
    await store.close();
  });

  it('summarizes unfinished work found in the log', async () => {
    const store = await newStore();
    const commandId = randomUUID();
    await store.append({ type: 'user.message', payload: { commandId, text: 'hi' } });
    await store.append({ type: 'turn.started', payload: { turnId: 't-1' } });
    await store.append({
      type: 'permission.requested',
      payload: {
        turnId: 't-1',
        requestId: 'p-1',
        toolCallId: null,
        title: 'Run',
        description: null,
        options: [{ optionId: 'allow', label: 'Allow', kind: 'allow_once' }],
      },
    });
    await store.close();

    const loaded = await SessionStore.load(store.dir, log);
    expect(loaded.recovered.openTurn).toEqual({ turnId: 't-1', pendingRequestIds: ['p-1'] });
    expect(loaded.recovered.userMessageCommandIds.has(commandId)).toBe(true);
    expect(loaded.recovered.startedTurnIds.has('t-1')).toBe(true);
    expect(loaded.recovered.detachedEmitted).toBe(false);
    await loaded.close();
  });

  it('replays acknowledged events from disk when the acked seq moves back', async () => {
    const store = await newStore();
    for (const text of ['a', 'b', 'c']) await store.append(delta(text));
    store.ack(4);
    expect(await readBufferedEvents(store)).toEqual([]);
    await store.rewindAck(2);
    expect(store.state.ackedSeq).toBe(2);
    expect((await readBufferedEvents(store)).map((event) => event.seq)).toEqual([3, 4]);
    await store.close();
  });

  it('keeps the git recovery state when its events are compacted', async () => {
    const store = await newStore(2, 1024);
    const head = 'a'.repeat(40);
    const linkId = randomUUID();
    const linked = {
      type: 'pull_request.linked',
      payload: {
        commandId: linkId,
        requestId: null,
        origin: 'user',
        number: 3,
        title: 'Title',
        draft: false,
        headRef: 'ws/x/root',
        baseRef: 'main',
      },
    } as const;
    try {
      store.state.pendingComposerEvent = linked;
      await store.append({
        type: 'branch.created',
        payload: { branch: 'ws/x/root', baseBranch: null, baseCommit: 'b'.repeat(40) },
      });
      await store.append({
        type: 'branch.pushed',
        payload: {
          branch: 'ws/x/root',
          headCommit: head,
          previousCommit: null,
          forced: false,
          commitCount: 0,
          commits: [],
        },
      });
      await store.append(linked);
      const last = store.lastSeq;
      store.ack(last);
      await store.append(delta('x'.repeat(650)));
      expect(store.state.checkpoint?.throughSeq).toBe(last);
    } finally {
      await store.close();
    }

    const loaded = await SessionStore.load(store.dir, log);
    try {
      expect(loaded.recovered.branchCreated?.baseCommit).toBe('b'.repeat(40));
      expect(loaded.recovered.lastPushedHead).toBe(head);
      expect(loaded.recovered.pullRequestCommandIds.has(linkId)).toBe(true);
    } finally {
      await loaded.close();
    }
  });

  it('keeps the git and the task recovery state together when their events are compacted', async () => {
    const store = await newStore(2, 4096);
    const head = 'c'.repeat(40);
    const stopId = randomUUID();
    const linkId = randomUUID();
    const usage = { driver: 'fake' as const, accountLabel: 'Example', planLabel: null, meters: [] };
    const task = {
      turnId: 't-1',
      toolCallId: null,
      kind: 'shell' as const,
      title: 'Watch',
      command: null,
      canStop: true,
    };
    const linked = {
      type: 'pull_request.linked',
      payload: {
        commandId: linkId,
        requestId: null,
        origin: 'user',
        number: 3,
        title: 'Title',
        draft: false,
        headRef: 'ws/x/root',
        baseRef: 'main',
      },
    } as const;
    try {
      store.state.pendingComposerEvent = linked;
      store.state.pushBaseline = 'd'.repeat(40);
      await store.append({
        type: 'branch.created',
        payload: { branch: 'ws/x/root', baseBranch: null, baseCommit: 'd'.repeat(40) },
      });
      await store.append({ type: 'task.started', payload: { ...task, taskId: 'live' } });
      await store.append({ type: 'task.started', payload: { ...task, taskId: 'stopped' } });
      await store.append({
        type: 'task.ended',
        payload: {
          taskId: 'stopped',
          status: 'stopped',
          exitCode: null,
          summary: null,
          commandId: stopId,
        },
      });
      await store.append({ type: 'usage.updated', payload: usage });
      await store.append({
        type: 'branch.pushed',
        payload: {
          branch: 'ws/x/root',
          headCommit: head,
          previousCommit: 'd'.repeat(40),
          forced: false,
          commitCount: 0,
          commits: [],
        },
      });
      await store.append(linked);
      const last = store.lastSeq;
      store.ack(last);
      await store.append(delta('x'.repeat(3000)));
      expect(store.state.checkpoint?.throughSeq).toBe(last);
    } finally {
      await store.close();
    }

    const loaded = await SessionStore.load(store.dir, log);
    try {
      expect((await readBufferedEvents(loaded)).map((event) => event.type)).toEqual([
        'assistant.delta',
      ]);
      expect(loaded.recovered.openTaskIds).toEqual(new Set(['live']));
      expect(loaded.hasCommand(stopId)).toBe(true);
      expect(loaded.recovered.lastUsage).toEqual(usage);
      expect(loaded.recovered.branchCreated?.branch).toBe('ws/x/root');
      expect(loaded.recovered.lastPushedHead).toBe(head);
      expect(loaded.recovered.pullRequestCommandIds.has(linkId)).toBe(true);
      expect(loaded.state.pushBaseline).toBe('d'.repeat(40));
    } finally {
      await loaded.close();
    }
  });

  it('F21: compacts acknowledged lines while preserving the open turn on recovery', async () => {
    const store = await newStore(2, 1024);
    const eventFile = join(store.dir, EVENTS_FILE);
    try {
      await store.append({ type: 'turn.started', payload: { turnId: 't-1' } });
      await store.append(delta('a'.repeat(650)));
      store.ack(3);
      const replayOffset = store.logEnd;
      expect((await store.append(delta('b'.repeat(650)))).seq).toBe(4);
      expect((await readFile(eventFile)).length).toBeLessThanOrEqual(1024);
      expect((await store.readPage(replayOffset, log)).events.map((event) => event.seq)).toEqual([
        4,
      ]);
    } finally {
      await store.close();
    }
    const loaded = await SessionStore.load(store.dir, log);
    try {
      expect(loaded.recovered.openTurn).toEqual({ turnId: 't-1', pendingRequestIds: [] });
      expect((await readBufferedEvents(loaded)).map((event) => event.seq)).toEqual([4]);
      await expect(loaded.rewindAck(2)).rejects.toThrow(/compacted/);
      expect(loaded.state.ackedSeq).toBe(3);
    } finally {
      await loaded.close();
    }
  });

  it('recovers browser state even when its opening event was compacted', async () => {
    const store = await newStore(2, 1024);
    try {
      await store.append({
        type: 'browser.opened',
        payload: { viewport: { width: 1280, height: 800 } },
      });
      await store.append(delta('a'.repeat(650)));
      const last = store.lastSeq;
      store.ack(last);
      await store.append(delta('b'.repeat(650)));
      expect(store.state.checkpoint?.throughSeq).toBe(last);
    } finally {
      await store.close();
    }
    const loaded = await SessionStore.load(store.dir, log);
    try {
      expect(loaded.recovered).toMatchObject({ browserOpen: true });
    } finally {
      await loaded.close();
    }
  });

  it('F21: waits for a substantial acknowledged prefix before rewriting a full log', async () => {
    const store = await newStore(2, 1024);
    const eventFile = join(store.dir, EVENTS_FILE);
    try {
      await store.append(delta('a'));
      await store.append(delta('b'.repeat(200)));
      const pending = await store.append(delta('c'.repeat(390)));
      const original = await readFile(eventFile, 'utf8');
      const replayOffset = store.logEnd;

      store.ack(2);
      await expect(store.append(delta('d'))).rejects.toThrow(/log.*limit/i);
      expect(await readFile(eventFile, 'utf8')).toBe(original);
      expect(store.lastSeq).toBe(pending.seq);

      store.ack(3);
      const appended = await store.append(delta('d'));
      expect(appended.seq).toBe(pending.seq + 1);
      expect(await readBufferedEvents(store)).toEqual([pending, appended]);
      expect((await store.readPage(replayOffset, log)).events).toEqual([appended]);
      expect(store.state.checkpoint?.throughSeq).toBe(3);
    } finally {
      await store.close();
    }
  });

  it('F21: persists an ack when an oversized legacy log has too little prefix to compact', async () => {
    const store = await newStore(2, 2048);
    const eventFile = join(store.dir, EVENTS_FILE);
    await store.append(delta('a'));
    await store.append(delta('b'.repeat(950)));
    await store.close();
    const original = await readFile(eventFile, 'utf8');

    const loaded = await SessionStore.load(store.dir, log, 1024);
    try {
      loaded.ack(2);
      await loaded.save();
      const saved = JSON.parse(await readFile(join(store.dir, STATE_FILE), 'utf8')) as {
        ackedSeq: number;
        checkpoint?: unknown;
      };
      expect(saved.ackedSeq).toBe(2);
      expect(saved.checkpoint).toBeUndefined();
      expect(await readFile(eventFile, 'utf8')).toBe(original);
    } finally {
      await loaded.close();
    }
  });

  it('F21: clears a fully acknowledged small log to admit a large event', async () => {
    const store = await newStore(2, 1024);
    try {
      await store.append(delta('a'));
      store.ack(2);
      const appended = await store.append(delta('b'.repeat(850)));
      expect(appended.seq).toBe(3);
      expect(await readBufferedEvents(store)).toEqual([appended]);
      expect(store.state.checkpoint?.throughSeq).toBe(2);
    } finally {
      await store.close();
    }
  });

  it('F21: refuses a write beyond the unacknowledged log budget without losing the backlog', async () => {
    const store = await newStore(2, 1024);
    const pending = await store.append(delta('a'.repeat(650)));
    try {
      await expect(store.append(delta('b'.repeat(650)))).rejects.toThrow(/log.*limit/i);
      expect(await readBufferedEvents(store)).toEqual([pending]);
      expect(store.lastSeq).toBe(2);
      store.ack(2);
      expect((await store.append(delta('b'.repeat(650)))).seq).toBe(3);
    } finally {
      await store.close();
    }
  });

  it.each(['missing log', 'short log', 'invalid complete line', 'gap'] as const)(
    'detects permanent loss: %s',
    async (problem) => {
      const store = await newStore();
      const first = await store.append(delta('first'));
      const second = await store.append(delta('second'));
      await store.close();
      const path = join(store.dir, EVENTS_FILE);
      switch (problem) {
        case 'missing log':
          await rm(path);
          break;
        case 'short log':
          await writeFile(path, JSON.stringify(first) + '\n');
          break;
        case 'invalid complete line':
          await appendFile(path, '{"not":"an event"}\n');
          break;
        case 'gap':
          await writeFile(path, JSON.stringify(second) + '\n');
          break;
      }
      await expect(SessionStore.load(store.dir, log)).rejects.toBeInstanceOf(
        LostSessionBufferError,
      );
      expect(await SessionStore.loadAll(root, log)).toEqual([]);
    },
  );

  it('skips unreadable session directories and deletes destroyed ones', async () => {
    const store = await newStore();
    await writeFile(join(root, 'not-a-session.txt'), 'x');
    const broken = join(root, randomUUID());
    await mkdir(broken);
    await writeFile(join(broken, STATE_FILE), '{ not json');
    const loaded = await SessionStore.loadAll(root, log);
    expect(loaded.map((s) => s.sessionId)).toEqual([store.sessionId]);
    for (const s of loaded) await s.close();

    await store.destroy();
    expect(await readdir(root)).not.toContain(store.sessionId);
    await expect(store.append(delta('late'))).rejects.toThrow(/closed/);
  });
});

it('retains Setup progress and interrupted runs across event log compaction', async () => {
  const store = await newStore(2, 2048);
  const completed = randomUUID();
  await store.append({
    type: 'script.started',
    payload: {
      runId: completed,
      origin: { kind: 'setup', stepIndex: 0, stepCount: 2 },
      title: 'First',
      command: 'exit 0',
      timeLimitMinutes: 1,
    },
  });
  await store.append({
    type: 'script.finished',
    payload: {
      runId: completed,
      outcome: 'succeeded',
      exitCode: 0,
      output: 'x'.repeat(800),
      truncated: false,
      blobKey: null,
      durationMs: 1,
    },
  });
  const interrupted = randomUUID();
  const started = await store.append({
    type: 'script.started',
    payload: {
      runId: interrupted,
      origin: { kind: 'setup', stepIndex: 1, stepCount: 2 },
      title: 'Second',
      command: 'sleep 10',
      timeLimitMinutes: 1,
    },
  });
  store.ack(started.seq);
  await store.append(delta('y'.repeat(1000)));
  await store.close();

  const loaded = await SessionStore.load(store.dir, log, 2048);
  try {
    expect(loaded.state.checkpoint?.throughSeq).toBe(started.seq);
    expect(setupProgress(loaded.recovered.scripts.setup)).toEqual({
      state: 'running',
      stepIndex: 1,
      stepCount: 2,
    });
    expect(loaded.recovered.scripts.open).toEqual([{ runId: interrupted, startedAt: started.ts }]);
    expect(await readFile(join(store.dir, STATE_FILE), 'utf8')).not.toContain('x'.repeat(800));
  } finally {
    await loaded.close();
  }
});
