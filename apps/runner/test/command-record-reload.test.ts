// F01: a prompt whose command record fails runs exactly once after the
// reload, whatever state write reaches the disk first. These tests force the
// order that made "a failed save while recording a command" (runner.test.ts)
// flaky: a state write already in flight when the prompt is recorded, which
// writes the state as it is in memory once its file is open.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type * as fsPromises from 'node:fs/promises';
import { join } from 'node:path';
import type { RunnerCommand } from '@app/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Runner } from '../src/runner.js';
import { SessionRuntime } from '../src/session/session-runtime.js';
import { SessionStore, sessionsRoot, STATE_FILE } from '../src/store/session-store.js';
import {
  expectCompleteLog,
  failPromptRecordOnce,
  Harness,
  permissionCommand,
  promptCommand,
  typesOf,
  waitFor,
} from './helpers.js';

// What the next state writes do, in order (an empty list: write normally).
// `hold` stops the write before its temporary file is opened, so before the
// state is serialised; `fail` refuses to open it, like a full disk.
type WriteStep = { kind: 'hold'; reached: () => void; gate: Promise<void> } | { kind: 'fail' };

const disk = vi.hoisted(() => ({
  steps: [] as WriteStep[],
  // State writes that opened their temporary file, and those renamed into place.
  started: 0,
  finished: 0,
  // Releases of every held write, for the cleanup.
  releases: [] as (() => void)[],
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof fsPromises>();
  // Hoisted above the imports: STATE_FILE is not available here.
  const isStateWrite = (path: unknown): boolean => String(path).endsWith('state.json.tmp');
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      if (isStateWrite(args[0])) {
        const step = disk.steps.shift();
        if (step?.kind === 'fail') {
          throw Object.assign(new Error('ENOSPC: no space left on device (synthetic)'), {
            code: 'ENOSPC',
          });
        }
        disk.started += 1;
        if (step?.kind === 'hold') {
          step.reached();
          await step.gate;
        }
      }
      return actual.open(...args);
    },
    rename: async (...args: Parameters<typeof actual.rename>) => {
      await actual.rename(...args);
      if (isStateWrite(args[0])) disk.finished += 1;
    },
  };
});

let h: Harness;
let runner: Runner;

beforeEach(async () => {
  disk.steps.length = 0;
  disk.started = 0;
  disk.finished = 0;
  h = await Harness.create();
});

afterEach(async () => {
  vi.restoreAllMocks();
  disk.steps.length = 0;
  for (const release of disk.releases.splice(0)) release();
  await h.cleanup();
});

// Holds the next state write; resolves `reached` once it is held.
function holdNextWrite(): { reached: Promise<void>; release: () => void } {
  let reached: () => void = () => undefined;
  let release: () => void = () => undefined;
  const reachedPromise = new Promise<void>((resolve) => {
    reached = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  disk.steps.push({ kind: 'hold', reached, gate });
  disk.releases.push(release);
  return { reached: reachedPromise, release };
}

function failNextWrite(): void {
  disk.steps.push({ kind: 'fail' });
}

function stateOnDisk(sessionId: string): {
  attached: boolean;
  ackedSeq: number;
} | null {
  try {
    return JSON.parse(
      readFileSync(join(sessionsRoot(h.dataDir), sessionId, STATE_FILE), 'utf8'),
    ) as { attached: boolean; ackedSeq: number };
  } catch {
    return null;
  }
}

// Every state write the runner started has reached the disk.
const writesSettled = (): boolean => disk.started === disk.finished;

// The state each reload read from disk: queued prompts and processed ids.
function captureReloads(): { queued: string[]; processed: string[] }[] {
  const reloads: { queued: string[]; processed: string[] }[] = [];
  const load = SessionStore.load.bind(SessionStore);
  vi.spyOn(SessionStore, 'load').mockImplementation(async (...args) => {
    const store = await load(...args);
    reloads.push({
      queued: store.state.queuedPrompts.map((prompt) => prompt.commandId),
      processed: [...store.state.processedCommandIds],
    });
    return store;
  });
  return reloads;
}

// Attaches a session with the server's acks held, once its state is written.
async function attachWithAcksHeld(): Promise<string> {
  const sessionId = randomUUID();
  runner = await h.startRunner();
  h.server.holdAcks = true;
  await h.attach(sessionId);
  await waitFor(
    () => stateOnDisk(sessionId)?.attached === true && writesSettled(),
    'attach state written',
  );
  return sessionId;
}

// Sends a prompt and waits until the runtime handled it: its id and the
// queued prompt are then in memory (or the record already failed).
async function sendPrompt(sessionId: string): Promise<RunnerCommand> {
  const handled = vi.spyOn(SessionRuntime.prototype, 'handleCommand');
  const prompt = promptCommand(sessionId);
  h.server.sendCommand(prompt);
  await waitFor(
    () => handled.mock.calls.some(([command]) => command.commandId === prompt.commandId),
    'prompt handled',
  );
  return prompt;
}

// Waits until the server's resend after the reload was handled, then counts
// the prompt's `user.message` lines in the runner's own log.
async function userMessagesOnRunnerDisk(sessionId: string, commandId: string): Promise<number> {
  await waitFor(() => h.storage.commands.get(commandId)?.status === 'acked', 'prompt acked');
  await (runner as unknown as { commands: Promise<void> }).commands;
  return readFileSync(join(sessionsRoot(h.dataDir), sessionId, 'events.jsonl'), 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as { type: string; payload: { commandId?: string } })
    .filter((event) => event.type === 'user.message' && event.payload.commandId === commandId)
    .length;
}

// Answers the turn's permission request and checks it ran once, to the end.
async function expectOneTurn(sessionId: string): Promise<void> {
  const requested = await h.nth(sessionId, 'permission.requested');
  h.server.sendCommand(permissionCommand(sessionId, requested.payload.requestId, 'allow'));
  const completed = await h.nth(sessionId, 'turn.completed');
  expect(completed.payload.stopReason).toBe('end_turn');
  expectCompleteLog(h.storage, sessionId);
  const types = typesOf(h.storage, sessionId);
  expect(types.filter((type) => type === 'user.message')).toHaveLength(1);
  expect(types.filter((type) => type === 'turn.started')).toHaveLength(1);
  expect(types).not.toContain('agent.error');
}

describe('F01: a failed command record, then the reload', () => {
  it('a state write in flight across the failed record (test injection): the prompt runs once', async () => {
    const sessionId = await attachWithAcksHeld();
    const reloads = captureReloads();
    // The runner saves the acked seq; that write is held before it serialises.
    const ackWrite = holdNextWrite();
    h.server.releaseAcks();
    await ackWrite.reached;
    const failures = failPromptRecordOnce();
    const prompt = await sendPrompt(sessionId);
    ackWrite.release();

    expect(await userMessagesOnRunnerDisk(sessionId, prompt.commandId)).toBe(1);
    await expectOneTurn(sessionId);
    expect(failures()).toBe(1);
    expect(reloads).toHaveLength(1);
  });

  it('the same order with the failure at the disk: the reload runs the prompt, the resend is only acked', async () => {
    const sessionId = await attachWithAcksHeld();
    const reloads = captureReloads();
    const ackWrite = holdNextWrite();
    h.server.releaseAcks();
    await ackWrite.reached;
    // The prompt's own state write, queued behind the held one, fails.
    failNextWrite();
    const prompt = await sendPrompt(sessionId);
    ackWrite.release();

    expect(await userMessagesOnRunnerDisk(sessionId, prompt.commandId)).toBe(1);
    await expectOneTurn(sessionId);
    // The held write stored the prompt with its id: the reload ran it from
    // the queue, and the server's resend was recognised as processed.
    expect(reloads).toHaveLength(1);
    expect(reloads[0]!.queued).toEqual([prompt.commandId]);
    expect(reloads[0]!.processed).toContain(prompt.commandId);
    expect(h.storage.commands.get(prompt.commandId)!.acks).toBe(1);
  });

  it('no state write in flight, the record fails at the disk: the resend runs the prompt once', async () => {
    const sessionId = await attachWithAcksHeld();
    h.server.releaseAcks();
    await waitFor(
      () =>
        stateOnDisk(sessionId)?.ackedSeq === h.storage.lastContiguous(sessionId) && writesSettled(),
      'acked seq written',
    );
    const reloads = captureReloads();
    failNextWrite();
    const prompt = await sendPrompt(sessionId);

    expect(await userMessagesOnRunnerDisk(sessionId, prompt.commandId)).toBe(1);
    await expectOneTurn(sessionId);
    // Neither the prompt nor its id reached the disk: the resend ran it.
    expect(reloads).toHaveLength(1);
    expect(reloads[0]!.queued).toEqual([]);
    expect(reloads[0]!.processed).not.toContain(prompt.commandId);
  });
});
