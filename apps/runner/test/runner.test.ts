import { MAX_FRAME_BYTES } from '@app/protocol';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDriver } from '../src/drivers/registry.js';
import { runGit } from '../src/git/git-command.js';
import { RESTARTED_DURING_TURN } from '../src/session/session-runtime.js';
import {
  SessionStateSchema,
  SessionStore,
  sessionsRoot,
  STATE_FILE,
} from '../src/store/session-store.js';
import {
  attachCommand,
  delay,
  expectCompleteLog,
  failPromptRecordOnce,
  Harness,
  permissionCommand,
  promptCommand,
  typesOf,
  waitFor,
} from './helpers.js';

let h: Harness;

beforeEach(async () => {
  h = await Harness.create();
});

afterEach(async () => {
  await h.cleanup();
});

// Sends a prompt, answers its permission request, waits for the turn to complete.
async function runTurn(sessionId: string, decision: 'allow' | 'deny', n = 1): Promise<void> {
  h.server.sendCommand(promptCommand(sessionId));
  const requested = await h.nth(sessionId, 'permission.requested', n);
  h.server.sendCommand(permissionCommand(sessionId, requested.payload.requestId, decision));
  await h.nth(sessionId, 'turn.completed', n);
}

async function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  );
}

it('shares Git objects but keeps session files, prompts and replay independent', async () => {
  const repository = await mkdtemp(join(h.dataDir, 'repo-'));
  const signal = new AbortController().signal;
  const git = (cwd: string, ...args: string[]) =>
    runGit(args, {
      cwd,
      signal,
      config: [
        ['user.name', 'Test Agent'],
        ['user.email', 'test@example.invalid'],
      ],
    });
  await git(repository, 'init', '-b', 'main');
  await git(repository, 'commit', '--allow-empty', '-m', 'Initial commit');
  const repoUrl = pathToFileURL(repository).href;
  const first = randomUUID();
  const second = randomUUID();
  const runner = await h.startRunner();
  h.server.sendCommand(
    attachCommand(first, { repoUrl, branch: 'worker/first', baseBranch: 'main' }),
  );
  const primary = (await h.nth(first, 'session.ready', 1)).payload.workdir;
  await writeFile(join(primary, 'first.txt'), 'first worktree\n');
  await git(primary, 'add', 'first.txt');
  await git(primary, 'commit', '-m', 'Commit a file in the first worktree');

  h.server.sendCommand({
    ...attachCommand(second, { repoUrl, branch: 'worker/second', baseBranch: 'main' }),
    sharedWorkspace: true,
  });
  const linked = (await h.nth(second, 'session.ready', 1)).payload.workdir;
  expect(linked).not.toBe(primary);
  expect(await exists(join(linked, 'first.txt'))).toBe(false);
  expect((await git(linked, 'show', 'worker/first:first.txt')).stdout).toBe('first worktree\n');
  expect((await git(primary, 'branch', '--show-current')).stdout.trim()).toBe('worker/first');
  expect((await git(linked, 'branch', '--show-current')).stdout.trim()).toBe('worker/second');

  for (const [id, word] of [
    [first, 'snowdrop'],
    [second, 'lavender'],
  ] as const) {
    h.server.sendCommand(promptCommand(id, `[fake:remember] ${word}`));
    await h.nth(id, 'turn.completed', 1);
  }
  h.server.sendCommand({
    kind: 'sandbox.sleep',
    sessionId: first,
    sessionIds: [first, second],
    commandId: randomUUID(),
  });
  await Promise.all([h.nth(first, 'session.sleeping', 1), h.nth(second, 'session.sleeping', 1)]);
  await h.stopRunner(runner);
  await h.restartServer(0);
  const wakeAttemptId = randomUUID();
  await h.startRunner({ config: { wakeAttemptId, wakeSessionId: second } });
  expect((await h.nth(second, 'session.resume_result', 1)).payload).toEqual({
    attemptId: wakeAttemptId,
    error: null,
  });
  expect(h.storage.ofType(first, 'session.resume_result')).toHaveLength(0);

  for (const [id, word] of [
    [second, 'lavender'],
    [first, 'snowdrop'],
  ] as const) {
    h.server.sendCommand(promptCommand(id, '[fake:recall]'));
    await h.nth(id, 'turn.completed', 2);
    expect(
      expectCompleteLog(h.storage, id)
        .filter((event) => event.type === 'assistant.delta')
        .map((event) => event.payload.text)
        .join(''),
    ).toContain(word);
    expect(await exists(join(sessionsRoot(h.dataDir), id, STATE_FILE))).toBe(true);
  }
});

it('can attach concurrent unborn worktrees before the first repository commit', async () => {
  const repository = await mkdtemp(join(h.dataDir, 'empty-repo-'));
  await runGit(['init', '-b', 'main'], { cwd: repository });
  const repoUrl = pathToFileURL(repository).href;
  const first = randomUUID();
  const second = randomUUID();
  const third = randomUUID();
  await h.startRunner();
  h.server.sendCommand(
    attachCommand(first, { repoUrl, branch: 'worker/first', baseBranch: 'main' }),
  );
  const primary = (await h.nth(first, 'session.ready', 1)).payload.workdir;
  h.server.sendCommand({
    ...attachCommand(second, { repoUrl, branch: 'worker/second', baseBranch: 'main' }),
    sharedWorkspace: true,
  });
  h.server.sendCommand({
    ...attachCommand(third, { repoUrl, branch: 'worker/third', baseBranch: 'main' }),
    sharedWorkspace: true,
  });
  const linked = (await h.nth(second, 'session.ready', 1)).payload.workdir;
  await h.nth(third, 'session.ready', 1);
  expect((await runGit(['symbolic-ref', '--short', 'HEAD'], { cwd: primary })).stdout.trim()).toBe(
    'worker/first',
  );
  expect((await runGit(['symbolic-ref', '--short', 'HEAD'], { cwd: linked })).stdout.trim()).toBe(
    'worker/second',
  );
  expect((await h.nth(second, 'branch.created', 1)).payload.baseCommit).toBeNull();
  expect((await h.nth(third, 'branch.created', 1)).payload.baseCommit).toBeNull();
});

it('F12: settles receipts after both sides restart and applies a pending resend only once', async () => {
  const sessionId = randomUUID();
  h.server.commandReceipts = true;
  h.server.holdReceiptConfirmations = true;
  const runner = await h.startRunner();
  await h.attach(sessionId);
  const first = randomUUID();
  const second = randomUUID();
  for (const commandId of [first, second]) {
    h.server.sendCommand({ commandId, sessionId, kind: 'session.configure', model: null });
  }
  await h.nth(sessionId, 'session.configured', 2);
  await waitFor(() => h.storage.commands.get(second)?.status === 'acked', 'configuration ack');
  await h.stopRunner(runner);
  const statePath = join(sessionsRoot(h.dataDir), sessionId, STATE_FILE);
  const receipts = async () =>
    SessionStateSchema.parse(JSON.parse(await readFile(statePath, 'utf8'))).processedCommandIds;
  expect(await receipts()).toEqual(expect.arrayContaining([first, second]));

  h.storage.forgetAck(second);
  await h.restartServer(0);
  h.server.commandReceipts = true;
  await h.startRunner();
  await vi.waitFor(async () => {
    expect(await receipts()).toEqual([]);
  });
  expect(h.storage.commands.get(first)).toMatchObject({ deliveries: 1, acks: 1 });
  expect(h.storage.commands.get(second)).toMatchObject({ deliveries: 2, acks: 2 });
  expect(h.storage.ofType(sessionId, 'session.configured').map((e) => e.payload.commandId)).toEqual(
    [first, second],
  );
});

it('refuses sleep during permission, then drains and resumes the same fake conversation', async () => {
  const sessionId = randomUUID();
  const runner = await h.startRunner();
  await h.attach(sessionId);
  h.server.sendCommand(promptCommand(sessionId));
  const permission = await h.nth(sessionId, 'permission.requested', 1);
  const refused = { kind: 'sandbox.sleep', sessionId, commandId: randomUUID() } as const;
  h.server.sendCommand(refused);
  await waitFor(
    () => h.storage.commands.get(refused.commandId)?.status === 'rejected',
    'sleep veto',
  );
  expect(h.storage.ofType(sessionId, 'session.sleeping')).toEqual([]);

  h.server.sendCommand(permissionCommand(sessionId, permission.payload.requestId, 'allow'));
  await h.nth(sessionId, 'turn.completed', 1);
  h.server.sendCommand(promptCommand(sessionId, '[fake:remember] sandpiper'));
  await h.nth(sessionId, 'turn.completed', 2);
  const sleep = { ...refused, commandId: randomUUID() };
  h.server.sendCommand(sleep);
  expect((await h.nth(sessionId, 'session.sleeping', 1)).payload.commandId).toBe(sleep.commandId);
  await waitFor(() => h.storage.commands.get(sleep.commandId)?.status === 'acked', 'sleep ack');
  await h.stopRunner(runner);
  const attemptId = randomUUID();
  await h.startRunner({ config: { wakeAttemptId: attemptId } });
  expect((await h.nth(sessionId, 'session.resume_result', 1)).payload).toEqual({
    attemptId,
    error: null,
  });

  const recall = promptCommand(sessionId, '[fake:recall]');
  h.server.sendCommand(recall);
  await h.nth(sessionId, 'turn.completed', 3);
  expect(h.storage.ofType(sessionId, 'assistant.delta').at(-1)?.payload.text).toBe('sandpiper');
  expect(
    h.storage
      .ofType(sessionId, 'user.message')
      .filter((event) => event.payload.commandId === recall.commandId),
  ).toHaveLength(1);
  expectCompleteLog(h.storage, sessionId);
});

describe('attach and turns', () => {
  it('records configuration received during admission before starting the turn', async () => {
    const sessionId = randomUUID();
    const commandId = randomUUID();
    let releaseConfig!: () => void;
    const configBlocked = new Promise<void>((resolve) => {
      releaseConfig = resolve;
    });
    let sentConfig = false;
    let writingConfig = false;
    let admitted = false;
    // eslint-disable-next-line @typescript-eslint/unbound-method -- called with the store as `this`
    const record = SessionStore.prototype.recordCommand;
    const spy = vi
      .spyOn(SessionStore.prototype, 'recordCommand')
      .mockImplementation(async function (this: SessionStore, id) {
        if (id === commandId) {
          writingConfig = true;
          await configBlocked;
        }
        await record.call(this, id);
      });
    h.server.turnAdmission = () => {
      if (!sentConfig) {
        sentConfig = true;
        h.server.sendCommand({
          commandId,
          sessionId,
          kind: 'session.configure',
          model: 'new-model',
        });
      }
      if (!writingConfig) return 409;
      admitted = true;
      return 204;
    };

    try {
      await h.startRunner();
      await h.attach(sessionId);
      h.server.sendCommand(promptCommand(sessionId));
      await waitFor(() => admitted, 'turn admitted while configuration was being recorded');
      await delay(100);
      releaseConfig();
      const configured = await h.nth(sessionId, 'session.configured', 1);
      const started = await h.nth(sessionId, 'turn.started', 1);
      expect(configured.payload.commandId).toBe(commandId);
      expect(configured.seq).toBeLessThan(started.seq);
    } finally {
      releaseConfig();
      spy.mockRestore();
    }
  });

  it('refuses a queued prompt when the previous turn exhausts its monthly budget', async () => {
    const sessionId = randomUUID();
    const first = promptCommand(sessionId);
    const second = promptCommand(sessionId);
    const checked: string[] = [];
    let pending = true;
    h.server.turnAdmission = (id, { commandId, throughSeq }) => {
      checked.push(commandId);
      if (pending || h.storage.lastContiguous(id) < throughSeq) {
        pending = false;
        return 409;
      }
      return commandId === first.commandId ? 204 : 429;
    };
    await h.startRunner();
    await h.attach(sessionId);
    h.server.sendCommand(first);
    const permission = await h.nth(sessionId, 'permission.requested', 1);
    h.server.sendCommand(second);
    await h.nth(sessionId, 'user.message', 2);
    h.server.sendCommand(permissionCommand(sessionId, permission.payload.requestId, 'allow'));
    await h.nth(sessionId, 'turn.completed', 1);
    const cancelled = await h.nth(sessionId, 'prompt.cancelled', 1);
    expect(cancelled.payload).toEqual({ commandId: second.commandId, reason: 'budget_exhausted' });
    expect(checked.filter((id) => id === first.commandId).length).toBeGreaterThan(1);
    expect(h.storage.ofType(sessionId, 'turn.started')).toHaveLength(1);
  });

  it('stores every event of an allowed turn exactly once, contiguous from nextSeq', async () => {
    const sessionId = randomUUID();
    await h.startRunner();
    await h.attach(sessionId);
    await runTurn(sessionId, 'allow');

    const events = expectCompleteLog(h.storage, sessionId);
    expect(h.storage.duplicateReceipts).toBe(0);
    expect(events[0]!.type).toBe('session.created'); // seq 1, written by the server
    expect(events[1]!.type).toBe('workspace.ready'); // seq 2 = nextSeq of the attach
    const types = typesOf(h.storage, sessionId);
    expect(types.slice(0, 6)).toEqual([
      'session.created',
      'workspace.ready',
      'session.ready',
      'agent.models',
      'user.message',
      'turn.started',
    ]);
    expect(types.at(-1)).toBe('turn.completed');
    for (const type of ['assistant.delta', 'tool.call', 'tool.result', 'permission.requested']) {
      expect(types).toContain(type);
    }
    expect(types.indexOf('permission.requested')).toBeLessThan(
      types.indexOf('permission.resolved'),
    );

    const ready = h.storage.ofType(sessionId, 'session.ready')[0]!;
    expect(ready.payload).toMatchObject({ workdir: join(h.dataDir, 'workspace'), driver: 'fake' });
    const resolved = h.storage.ofType(sessionId, 'permission.resolved')[0]!;
    expect(resolved.payload).toMatchObject({
      decision: 'allow',
      optionId: 'allow',
      source: 'user',
    });
    const results = h.storage.ofType(sessionId, 'tool.result');
    expect(results.map((event) => event.payload.status)).toEqual(['completed', 'completed']);
    expect(results[1]!.payload.output).toContain('hello from the sandbox');
    const completed = h.storage.ofType(sessionId, 'turn.completed')[0]!;
    expect(completed.payload.stopReason).toBe('end_turn');
    expect(completed.payload.usageSource).toBe('driver');
    expect(completed.payload.usage?.outputTokens).toBeGreaterThan(0);
    const text = h.storage
      .ofType(sessionId, 'assistant.delta')
      .map((event) => event.payload.text)
      .join('');
    expect(text).toContain('You asked: Add a health check.');
    expect(text).toContain('The command succeeded.');
    for (const record of h.storage.commands.values()) {
      expect(record).toMatchObject({ status: 'acked', acks: 1 });
    }
  });

  it('reports a denied permission as a failed tool result and still completes the turn', async () => {
    const sessionId = randomUUID();
    await h.startRunner();
    await h.attach(sessionId);
    await runTurn(sessionId, 'deny');

    expectCompleteLog(h.storage, sessionId);
    const resolved = h.storage.ofType(sessionId, 'permission.resolved')[0]!;
    expect(resolved.payload).toMatchObject({ decision: 'deny', optionId: 'deny', source: 'user' });
    const results = h.storage.ofType(sessionId, 'tool.result');
    expect(results[1]!.payload).toMatchObject({
      status: 'failed',
      output: 'Permission denied by the user',
    });
    const text = h.storage
      .ofType(sessionId, 'assistant.delta')
      .map((event) => event.payload.text)
      .join('');
    expect(text).toContain('Okay, I skipped running the command.');
    expect(h.storage.ofType(sessionId, 'turn.completed')[0]!.payload.stopReason).toBe('end_turn');
  });

  it('runs queued prompts one at a time, in order', async () => {
    const sessionId = randomUUID();
    await h.startRunner();
    await h.attach(sessionId);
    h.server.sendCommand(promptCommand(sessionId, 'first'));
    h.server.sendCommand(promptCommand(sessionId, 'second'));
    for (const n of [1, 2]) {
      const requested = await h.nth(sessionId, 'permission.requested', n);
      h.server.sendCommand(permissionCommand(sessionId, requested.payload.requestId, 'allow'));
      await h.nth(sessionId, 'turn.completed', n);
    }
    expectCompleteLog(h.storage, sessionId);
    const types = typesOf(h.storage, sessionId).filter((type) => type.startsWith('turn.'));
    expect(types).toEqual(['turn.started', 'turn.completed', 'turn.started', 'turn.completed']);
    const messages = h.storage.ofType(sessionId, 'user.message').map((event) => event.payload.text);
    expect(messages).toEqual(['first', 'second']);
  });

  it('reports a driver exception as agent.error and turn.completed(error)', async () => {
    const sessionId = randomUUID();
    await h.startRunner({
      driverFactory: () => ({
        id: 'fake',
        startSession: () =>
          Promise.resolve({
            runTurn: () => Promise.reject(new Error('agent exploded')),
            close: () => Promise.resolve(),
          }),
      }),
    });
    await h.attach(sessionId);
    h.server.sendCommand(promptCommand(sessionId));
    const completed = await h.nth(sessionId, 'turn.completed');
    expect(completed.payload.stopReason).toBe('error');
    const error = h.storage.ofType(sessionId, 'agent.error')[0]!;
    expect(error.payload).toMatchObject({ message: 'agent exploded', fatal: false });
    expect(error.payload.turnId).toBe(completed.payload.turnId);
    expectCompleteLog(h.storage, sessionId);
  });

  it('reports an unavailable driver as fatal and cancels queued prompts on detach', async () => {
    // F24: independent of what is installed. The production driver factory is
    // used, so the real Codex driver tries to start `codex`; the test setup
    // redirects that spawn to a missing path (the "not installed" case). As a
    // second guard, a `codex` first on PATH records any start in a marker
    // file: if the redirect ever broke, the test fails instead of running the
    // real CLI.
    const bin = await mkdtemp(join(tmpdir(), 'orch-fake-cli-'));
    const marker = join(bin, 'started');
    await writeFile(join(bin, 'codex'), `#!/bin/sh\ntouch "${marker}"\nsleep 30\n`, {
      mode: 0o755,
    });
    const previousPath = process.env.PATH;
    process.env.PATH = `${bin}:${previousPath ?? ''}`;
    try {
      await checkUnavailableDriver();
      expect(existsSync(marker)).toBe(false);
    } finally {
      process.env.PATH = previousPath;
      await rm(bin, { recursive: true, force: true });
    }
  });

  async function checkUnavailableDriver(): Promise<void> {
    const sessionId = randomUUID();
    await h.startRunner({ driverFactory: createDriver });
    h.server.sendCommand({
      kind: 'session.attach',
      commandId: randomUUID(),
      sessionId,
      name: 'codex session',
      driver: 'codex',
      repoUrl: null,
      nextSeq: 2,
    });
    const error = await h.nth(sessionId, 'agent.error');
    expect(error.payload).toMatchObject({ code: 'driver_unavailable', fatal: true, turnId: null });
    const queued = promptCommand(sessionId);
    h.server.sendCommand(queued);
    await h.nth(sessionId, 'user.message');
    h.server.sendCommand({
      kind: 'session.detach',
      commandId: randomUUID(),
      sessionId,
      reason: 'driver_failed',
    });
    expect((await h.nth(sessionId, 'prompt.cancelled')).payload).toEqual({
      commandId: queued.commandId,
      reason: 'detached',
    });
    expect((await h.nth(sessionId, 'session.detached')).payload.reason).toBe('driver_failed');
    expect(h.storage.ofType(sessionId, 'turn.started')).toHaveLength(0);
    expect(h.storage.ofType(sessionId, 'session.ready')).toHaveLength(0);
    expectCompleteLog(h.storage, sessionId);
  }
});

describe('F09: large events', () => {
  it('delivers an output larger than the server frame limit, then later events', async () => {
    const sessionId = randomUUID();
    const output = 'line of tool output\n'.repeat(Math.ceil((MAX_FRAME_BYTES * 1.2) / 20));
    await h.startRunner({
      driverFactory: () => ({
        id: 'fake',
        startSession: () =>
          Promise.resolve({
            runTurn: (turn) => {
              turn.emit({
                type: 'tool.call',
                payload: {
                  turnId: turn.turnId,
                  toolCallId: 'c',
                  name: 'cat',
                  title: 'Read a big file',
                  kind: 'read',
                  input: null,
                },
              });
              turn.emit({
                type: 'tool.result',
                payload: { turnId: turn.turnId, toolCallId: 'c', status: 'completed', output },
              });
              turn.emit({
                type: 'assistant.delta',
                payload: { turnId: turn.turnId, messageId: 'm', text: 'done' },
              });
              return Promise.resolve({ stopReason: 'end_turn', usage: null });
            },
            close: () => Promise.resolve(),
          }),
      }),
    });
    await h.attach(sessionId);
    h.server.sendCommand(promptCommand(sessionId));
    await h.nth(sessionId, 'turn.completed');
    const stored = h.storage.ofType(sessionId, 'tool.result')[0]!;
    expect(stored.payload.output.length).toBe(output.length);
    expect(h.storage.protocolErrors).toEqual([]);
    expectCompleteLog(h.storage, sessionId);
  });
});

describe('connection loss and resend', () => {
  it('finishes a turn across a server outage with a contiguous log', async () => {
    const sessionId = randomUUID();
    await h.startRunner();
    await h.attach(sessionId);
    h.server.sendCommand(promptCommand(sessionId));
    await h.nth(sessionId, 'assistant.delta');
    const storedBefore = h.storage.list(sessionId).length;

    // The turn keeps running while the server is down: events go to disk only.
    await h.restartServer(300);
    const requested = await h.nth(sessionId, 'permission.requested');
    h.server.sendCommand(permissionCommand(sessionId, requested.payload.requestId, 'allow'));
    await h.nth(sessionId, 'turn.completed');

    const events = expectCompleteLog(h.storage, sessionId);
    expect(events.length).toBeGreaterThan(storedBefore);
    expect(h.storage.ofType(sessionId, 'turn.completed')[0]!.payload.stopReason).toBe('end_turn');
  });

  it('survives killed sockets during a turn (server keeps listening)', async () => {
    const sessionId = randomUUID();
    await h.startRunner();
    await h.attach(sessionId);
    h.server.sendCommand(promptCommand(sessionId));
    await h.nth(sessionId, 'assistant.delta');
    h.server.killConnections();
    await delay(50);
    h.server.killConnections();
    const requested = await h.nth(sessionId, 'permission.requested');
    h.server.killConnections();
    h.server.sendCommand(permissionCommand(sessionId, requested.payload.requestId, 'allow'));
    await h.nth(sessionId, 'turn.completed');
    expectCompleteLog(h.storage, sessionId);
    expect(h.server.connections).toBeGreaterThanOrEqual(3);
  });

  it('resends events the server received but never committed', async () => {
    const sessionId = randomUUID();
    await h.startRunner();
    await h.attach(sessionId);
    const committed = h.storage.lastContiguous(sessionId);

    h.server.commitEvents = false;
    h.server.sendCommand(promptCommand(sessionId));
    await waitFor(() => h.server.uncommittedReceipts >= 5, 'uncommitted events');
    expect(h.storage.lastContiguous(sessionId)).toBe(committed);

    // Crash before commit: the received events are lost.
    await h.restartServer(100);
    const requested = await h.nth(sessionId, 'permission.requested');
    h.server.sendCommand(permissionCommand(sessionId, requested.payload.requestId, 'allow'));
    await h.nth(sessionId, 'turn.completed');
    expectCompleteLog(h.storage, sessionId);
    expect(h.storage.ofType(sessionId, 'user.message')).toHaveLength(1);
  });

  it('resends from disk when the server holds less than it acknowledged', async () => {
    const sessionId = randomUUID();
    await h.startRunner();
    await h.attach(sessionId);
    await runTurn(sessionId, 'allow');
    const total = h.storage.list(sessionId).length;

    // Database restored from an older backup: everything after seq 3 is gone.
    h.storage.truncate(sessionId, 3);
    h.server.killConnections();
    await waitFor(() => h.storage.list(sessionId).length === total, 'events resent from disk');
    expectCompleteLog(h.storage, sessionId);
  });

  it('resends unacked events after a runner restart on the same data dir', async () => {
    const sessionId = randomUUID();
    const first = await h.startRunner();
    await h.attach(sessionId);
    const committed = h.storage.lastContiguous(sessionId);

    h.server.commitEvents = false;
    h.server.sendCommand(promptCommand(sessionId));
    await waitFor(
      () => h.server.received.some((event) => event.type === 'permission.requested'),
      'permission.requested received',
    );
    const requested = h.server.received.find((event) => event.type === 'permission.requested')!;
    h.server.sendCommand(permissionCommand(sessionId, requested.payload.requestId, 'allow'));
    await waitFor(
      () => h.server.received.some((event) => event.type === 'turn.completed'),
      'turn.completed received',
    );
    const lastSeq = Math.max(...h.server.received.map((event) => event.seq));
    await h.stopRunner(first);
    expect(h.storage.lastContiguous(sessionId)).toBe(committed);

    h.server.commitEvents = true;
    await h.startRunner();
    await waitFor(() => h.storage.lastContiguous(sessionId) === lastSeq, 'resent events');
    expectCompleteLog(h.storage, sessionId);
    expect(h.storage.ofType(sessionId, 'turn.completed')[0]!.payload.stopReason).toBe('end_turn');
  });

  it('closes a turn interrupted by a runner restart, then accepts new prompts', async () => {
    const sessionId = randomUUID();
    const first = await h.startRunner();
    await h.attach(sessionId);
    h.server.sendCommand(promptCommand(sessionId));
    await h.nth(sessionId, 'permission.requested');
    await h.stopRunner(first);

    await h.startRunner();
    const completed = await h.nth(sessionId, 'turn.completed');
    expect(completed.payload).toMatchObject({ stopReason: 'error', usage: null });
    const error = h.storage.ofType(sessionId, 'agent.error')[0]!;
    expect(error.payload).toMatchObject({ message: RESTARTED_DURING_TURN, fatal: false });
    const resolved = h.storage.ofType(sessionId, 'permission.resolved')[0]!;
    expect(resolved.payload).toMatchObject({ decision: 'deny', source: 'cancelled' });

    // The driver was restarted: the session is usable again.
    await runTurn(sessionId, 'allow', 2);
    expect(h.storage.ofType(sessionId, 'turn.completed')[1]!.payload.stopReason).toBe('end_turn');
    expectCompleteLog(h.storage, sessionId);
    expect(h.storage.ofType(sessionId, 'session.ready')).toHaveLength(1);
  });

  it('reruns a prompt that was accepted but not started when the runner stopped', async () => {
    const sessionId = randomUUID();
    const first = await h.startRunner();
    await h.attach(sessionId);
    h.server.sendCommand(promptCommand(sessionId, 'first'));
    await h.nth(sessionId, 'permission.requested');
    h.server.sendCommand(promptCommand(sessionId, 'second'));
    await h.nth(sessionId, 'user.message', 2);
    await h.stopRunner(first);

    await h.startRunner();
    const requested = await h.nth(sessionId, 'permission.requested', 2);
    h.server.sendCommand(permissionCommand(sessionId, requested.payload.requestId, 'allow'));
    await h.nth(sessionId, 'turn.completed', 2);
    const completions = h.storage.ofType(sessionId, 'turn.completed');
    expect(completions.map((event) => event.payload.stopReason)).toEqual(['error', 'end_turn']);
    expect(h.storage.ofType(sessionId, 'user.message')).toHaveLength(2);
    expectCompleteLog(h.storage, sessionId);
  });

  it('reconnects after a dead connection (no frame from the server)', async () => {
    await h.cleanup();
    h = await Harness.create({ silent: true });
    await h.startRunner({ deadConnectionTimeoutMs: 200, awaitWelcome: false });
    await waitFor(() => h.storage.hellos.length >= 3, 'three hellos');
    expect(h.server.connections).toBeGreaterThanOrEqual(3);
  });

  it('keeps retrying with a wrong token and never connects', async () => {
    await h.startRunner({ config: { runnerToken: 'wrong' }, awaitWelcome: false });
    await waitFor(() => h.server.unauthorized >= 3, 'three refused attempts');
    expect(h.server.connections).toBe(0);
  });
});

describe('command idempotency', () => {
  it('processes a command once, even when delivered again on the same and later connections', async () => {
    const sessionId = randomUUID();
    await h.startRunner();
    const attach = {
      kind: 'session.attach' as const,
      commandId: randomUUID(),
      sessionId,
      name: 'test',
      driver: 'fake' as const,
      repoUrl: null,
      nextSeq: 2,
    };
    h.server.sendCommand(attach);
    h.server.redeliver(attach.commandId);
    await h.nth(sessionId, 'session.ready');

    const prompt = promptCommand(sessionId);
    h.server.sendCommand(prompt);
    h.server.redeliver(prompt.commandId);
    h.server.redeliver(prompt.commandId);
    const requested = await h.nth(sessionId, 'permission.requested');

    // The ack is lost: the server resends on the next connection.
    h.storage.forgetAck(prompt.commandId);
    h.storage.forgetAck(attach.commandId);
    h.server.killConnections();
    await waitFor(() => h.storage.commands.get(prompt.commandId)!.acks >= 4, 'prompt acks');

    const answer = permissionCommand(sessionId, requested.payload.requestId, 'allow');
    h.server.sendCommand(answer);
    h.server.redeliver(answer.commandId);
    await h.nth(sessionId, 'turn.completed');
    await waitFor(() => h.storage.commands.get(answer.commandId)!.acks >= 2, 'answer acks');

    expectCompleteLog(h.storage, sessionId);
    expect(h.storage.ofType(sessionId, 'session.ready')).toHaveLength(1);
    expect(h.storage.ofType(sessionId, 'user.message')).toHaveLength(1);
    expect(h.storage.ofType(sessionId, 'turn.started')).toHaveLength(1);
    expect(h.storage.ofType(sessionId, 'permission.resolved')).toHaveLength(1);
    expect(h.storage.commands.get(attach.commandId)!.acks).toBe(3);
    expect(h.storage.commands.get(prompt.commandId)!.rejects).toBe(0);
  });

  it('rejects commands for unknown sessions and a second attach', async () => {
    const sessionId = randomUUID();
    await h.startRunner();
    const orphan = promptCommand(randomUUID());
    h.server.sendCommand(orphan);
    await waitFor(() => h.storage.commands.get(orphan.commandId)!.status === 'rejected', 'reject');
    expect(h.storage.commands.get(orphan.commandId)!.rejectMessage).toBe('Unknown session');

    await h.attach(sessionId);
    const again = {
      kind: 'session.attach' as const,
      commandId: randomUUID(),
      sessionId,
      name: 'again',
      driver: 'fake' as const,
      repoUrl: null,
      nextSeq: 2,
    };
    h.server.sendCommand(again);
    await waitFor(() => h.storage.commands.get(again.commandId)!.status === 'rejected', 'reject');
  });
});

describe('cancel, detach and close', () => {
  it('cancels a turn waiting for permission', async () => {
    const sessionId = randomUUID();
    await h.startRunner();
    await h.attach(sessionId);
    h.server.sendCommand(promptCommand(sessionId));
    await h.nth(sessionId, 'permission.requested');
    h.server.sendCommand({ kind: 'session.cancel', commandId: randomUUID(), sessionId });
    const completed = await h.nth(sessionId, 'turn.completed');
    expect(completed.payload.stopReason).toBe('cancelled');
    const resolved = h.storage.ofType(sessionId, 'permission.resolved')[0]!;
    expect(resolved.payload).toMatchObject({
      decision: 'deny',
      optionId: null,
      source: 'cancelled',
    });
    expectCompleteLog(h.storage, sessionId);
  });

  it('cancels a streaming turn, then runs the next queued prompt', async () => {
    const sessionId = randomUUID();
    await h.startRunner();
    await h.attach(sessionId);
    h.server.sendCommand(promptCommand(sessionId, 'first'));
    h.server.sendCommand(promptCommand(sessionId, 'second'));
    await h.nth(sessionId, 'assistant.delta');
    h.server.sendCommand({ kind: 'session.cancel', commandId: randomUUID(), sessionId });
    const first = await h.nth(sessionId, 'turn.completed');
    expect(first.payload.stopReason).toBe('cancelled');

    const secondTurn = await h.nth(sessionId, 'turn.started', 2);
    const ofSecondTurn = () =>
      h.storage
        .ofType(sessionId, 'permission.requested')
        .find((event) => event.payload.turnId === secondTurn.payload.turnId);
    await waitFor(() => ofSecondTurn() !== undefined, 'permission request of the second turn');
    const requested = ofSecondTurn()!;
    h.server.sendCommand(permissionCommand(sessionId, requested.payload.requestId, 'allow'));
    const second = await h.nth(sessionId, 'turn.completed', 2);
    expect(second.payload.stopReason).toBe('end_turn');
    expectCompleteLog(h.storage, sessionId);
  });

  it('detaches: cancels the turn, drops queued prompts, emits session.detached last', async () => {
    const sessionId = randomUUID();
    await h.startRunner();
    await h.attach(sessionId);
    h.server.sendCommand(promptCommand(sessionId, 'first'));
    h.server.sendCommand(promptCommand(sessionId, 'second'));
    await h.nth(sessionId, 'permission.requested');
    h.server.sendCommand({
      kind: 'session.detach',
      commandId: randomUUID(),
      sessionId,
      reason: 'stop_requested',
    });
    const detached = await h.nth(sessionId, 'session.detached');
    expect(detached.payload.reason).toBe('stop_requested');
    expect(typesOf(h.storage, sessionId).at(-1)).toBe('session.detached');
    expect(h.storage.ofType(sessionId, 'turn.started')).toHaveLength(1);
    expect(h.storage.ofType(sessionId, 'turn.completed')[0]!.payload.stopReason).toBe('cancelled');

    const late = promptCommand(sessionId);
    h.server.sendCommand(late);
    await waitFor(() => h.storage.commands.get(late.commandId)!.status === 'rejected', 'reject');
    expect(h.storage.commands.get(late.commandId)!.rejectMessage).toBe('Session is detached');
    await delay(100);
    expect(typesOf(h.storage, sessionId).at(-1)).toBe('session.detached');
    expectCompleteLog(h.storage, sessionId);
  });

  it('stops a session closed by the server: no more events, buffer deleted', async () => {
    const sessionId = randomUUID();
    await h.startRunner();
    await h.attach(sessionId);
    h.server.sendCommand(promptCommand(sessionId));
    await h.nth(sessionId, 'assistant.delta');
    h.server.closeSession(sessionId, 'session is stopped');
    const dir = join(sessionsRoot(h.dataDir), sessionId);
    for (let i = 0; i < 100 && (await exists(dir)); i++) await delay(20);
    expect(await exists(dir)).toBe(false);
    // Events already in flight when the server closed the session may arrive; nothing after.
    const inFlight = h.storage.closedReceipts;
    await delay(200);
    expect(h.storage.closedReceipts).toBe(inFlight);
    expect(h.storage.protocolErrors).toEqual([]);
    expect(h.storage.ofType(sessionId, 'turn.completed')).toHaveLength(0);

    const late = promptCommand(sessionId);
    h.server.sendCommand(late);
    await waitFor(() => h.storage.commands.get(late.commandId)!.status === 'rejected', 'reject');
    expect(h.storage.commands.get(late.commandId)!.rejectMessage).toBe('Unknown session');
  });

  it('drops sessions listed as closed in welcome', async () => {
    const sessionId = randomUUID();
    await h.startRunner();
    await h.attach(sessionId);
    h.storage.closed.add(sessionId);
    h.server.killConnections();
    const dir = join(sessionsRoot(h.dataDir), sessionId);
    for (let i = 0; i < 100 && (await exists(dir)); i++) await delay(20);
    expect(await exists(dir)).toBe(false);
    h.server.killConnections();
    await waitFor(() => h.storage.hellos.length >= 3, 'third hello');
    expect(h.storage.hellos.at(-1)!.sessions).toEqual([]);
  });
});

describe('F01: recovery after a storage failure', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('reloads the session from disk and runs the prompt that was kept queued', async () => {
    const sessionId = randomUUID();
    await h.startRunner();
    await h.attach(sessionId);
    // eslint-disable-next-line @typescript-eslint/unbound-method -- called with the store as `this`
    const append = SessionStore.prototype.append;
    let failures = 0;
    vi.spyOn(SessionStore.prototype, 'append').mockImplementation(function (
      this: SessionStore,
      body,
    ) {
      if (failures === 0 && body.type === 'turn.started') {
        failures += 1;
        return Promise.reject(new Error('synthetic ENOSPC'));
      }
      return append.call(this, body);
    });
    await runTurn(sessionId, 'allow');
    expect(failures).toBe(1);
    expectCompleteLog(h.storage, sessionId);
    expect(h.storage.duplicateReceipts).toBe(0);
    const types = typesOf(h.storage, sessionId);
    expect(types.filter((type) => type === 'turn.started')).toHaveLength(1);
    expect(types).not.toContain('agent.error');
    expect(h.storage.ofType(sessionId, 'turn.completed')[0]!.payload.stopReason).toBe('end_turn');
  });

  it('backs off while the storage keeps failing, instead of reloading every second', async () => {
    const sessionId = randomUUID();
    await h.startRunner();
    await h.attach(sessionId);
    const connectionsBefore = h.server.connections;
    // eslint-disable-next-line @typescript-eslint/unbound-method -- called with the store as `this`
    const append = SessionStore.prototype.append;
    vi.spyOn(SessionStore.prototype, 'append').mockImplementation(function (
      this: SessionStore,
      body,
    ) {
      return body.type === 'turn.started'
        ? Promise.reject(new Error('synthetic ENOSPC'))
        : append.call(this, body);
    });
    const load = vi.spyOn(SessionStore, 'load');
    h.server.sendCommand(promptCommand(sessionId));
    await delay(1500);
    // 20 ms doubling to 200 ms: about 8 reloads in 1.5 s; without backoff, dozens.
    expect(load.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(load.mock.calls.length).toBeLessThanOrEqual(12);
    // No command was dropped (the prompt was acked first): the shared socket stays up.
    expect(h.server.connections).toBe(connectionsBefore);
  });

  it('a failed save while recording a command: the command still runs after the reload', async () => {
    const sessionId = randomUUID();
    await h.startRunner();
    await h.attach(sessionId);
    const failures = failPromptRecordOnce();
    await runTurn(sessionId, 'allow');
    expect(failures()).toBe(1);
    expectCompleteLog(h.storage, sessionId);
    expect(typesOf(h.storage, sessionId).filter((type) => type === 'user.message')).toHaveLength(1);
  });

  it('one session that cannot rewind does not stop the welcome for the others', async () => {
    const broken = randomUUID();
    const healthy = randomUUID();
    await h.startRunner();
    await h.attach(broken);
    await h.attach(healthy);
    await runTurn(broken, 'allow');
    const total = h.storage.list(healthy).length;
    const totalBroken = h.storage.list(broken).length;
    // Database restored from an older backup: both sessions must be rewound.
    h.storage.truncate(broken, 3);
    h.storage.truncate(healthy, 2);
    // eslint-disable-next-line @typescript-eslint/unbound-method -- called with the store as `this`
    const rewind = SessionStore.prototype.rewindAck;
    let failures = 0;
    vi.spyOn(SessionStore.prototype, 'rewindAck').mockImplementation(function (
      this: SessionStore,
      ...args
    ) {
      // Fails once on a healthy store (a read error, or a full disk on save).
      if (this.sessionId === broken && failures === 0) {
        failures += 1;
        return Promise.reject(new Error('synthetic EIO'));
      }
      return rewind.apply(this, args);
    });
    h.server.killConnections();
    await waitFor(() => h.storage.list(healthy).length === total, 'healthy session resent');
    await runTurn(healthy, 'allow');
    expectCompleteLog(h.storage, healthy);
    // The failed session is reloaded, then resent on a new connection.
    await waitFor(() => h.storage.list(broken).length === totalBroken, 'failed session resent');
    expectCompleteLog(h.storage, broken);
  });

  it('a welcome that needs a rewind mid-reload does not reload the session a second time', async () => {
    const sessionId = randomUUID();
    await h.startRunner();
    await h.attach(sessionId);
    await runTurn(sessionId, 'allow');
    // eslint-disable-next-line @typescript-eslint/unbound-method -- called with the store as `this`
    const append = SessionStore.prototype.append;
    let appendFailures = 0;
    vi.spyOn(SessionStore.prototype, 'append').mockImplementation(function (
      this: SessionStore,
      body,
    ) {
      if (appendFailures === 0 && body.type === 'turn.started') {
        appendFailures += 1;
        return Promise.reject(new Error('synthetic ENOSPC'));
      }
      return append.call(this, body);
    });
    // Holds the reload after it closed the failed runtime's store and before
    // the new runtime replaces it: the window where a welcome still sees the
    // failed runtime.
    const load = SessionStore.load.bind(SessionStore);
    let held = false;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const loads = vi.spyOn(SessionStore, 'load').mockImplementation(async (...args) => {
      if (!held) {
        held = true;
        await gate;
      }
      return load(...args);
    });
    // eslint-disable-next-line @typescript-eslint/unbound-method -- called with the store as `this`
    const rewind = SessionStore.prototype.rewindAck;
    let refusedRewinds = 0;
    vi.spyOn(SessionStore.prototype, 'rewindAck').mockImplementation(function (
      this: SessionStore,
      ...args
    ) {
      return rewind.apply(this, args).catch((error: unknown) => {
        refusedRewinds += 1;
        throw error;
      });
    });

    h.server.sendCommand(promptCommand(sessionId));
    await waitFor(() => held, 'reload in progress');
    // Database restored from an older backup, and the socket drops: the
    // welcome asks the session being reloaded to rewind, on its closed store.
    h.storage.truncate(sessionId, 3);
    h.server.killConnections();
    await waitFor(() => refusedRewinds === 1, 'rewind refused by the closed store');
    release();

    await waitFor(
      () =>
        h.storage.ofType(sessionId, 'permission.requested').length >= 2 ||
        h.storage.ofType(sessionId, 'turn.completed').length >= 2,
      'the resumed turn',
    );
    const requested = h.storage.ofType(sessionId, 'permission.requested')[1];
    if (requested !== undefined) {
      h.server.sendCommand(permissionCommand(sessionId, requested.payload.requestId, 'allow'));
    }
    const completed = await h.nth(sessionId, 'turn.completed', 2);
    // Longer than any reload delay (200 ms at most here): a second reload
    // would have halted the resumed runtime by now.
    await delay(400);
    expect(appendFailures).toBe(1);
    expect(loads).toHaveBeenCalledTimes(1);
    expect(completed.payload.stopReason).toBe('end_turn');
    expect(typesOf(h.storage, sessionId)).not.toContain('agent.error');
    expectCompleteLog(h.storage, sessionId);
  });
});

it('runs a session recorded in the removed agent host mode with its own driver in the sandbox', async () => {
  const sessionId = randomUUID();
  const runner = await h.startRunner();
  await h.attach(sessionId);
  await h.stopRunner(runner);
  // A buffer written by a runner that still had the mode.
  const statePath = join(sessionsRoot(h.dataDir), sessionId, STATE_FILE);
  const legacy = JSON.parse(await readFile(statePath, 'utf8')) as {
    session: Record<string, unknown>;
  };
  legacy.session.agentExecutionMode = 'agent_host';
  await writeFile(statePath, JSON.stringify(legacy));
  expect(SessionStateSchema.parse(legacy).session).not.toHaveProperty('agentExecutionMode');
  // What the hosted fake saved at its last `[fake:remember]`, and no local transcript.
  const directory = join(sessionsRoot(h.dataDir), sessionId);
  await writeFile(join(directory, 'hosted-fake-checkpoint.txt'), 'snowdrop');

  await h.startRunner();
  h.server.sendCommand(promptCommand(sessionId, '[fake:recall]'));
  await h.nth(sessionId, 'turn.completed', 1);
  expect(h.storage.ofType(sessionId, 'agent.error')).toEqual([]);
  expect(
    h.storage
      .ofType(sessionId, 'assistant.delta')
      .map((event) => event.payload.text)
      .join(''),
  ).toBe('snowdrop');
  expect(existsSync(join(directory, 'hosted-fake-checkpoint.txt'))).toBe(false);
});
