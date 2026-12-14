import { randomUUID } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import {
  MAX_RUNNER_ENVIRONMENT_ATTEMPTS,
  MAX_SCRIPT_OUTPUT_CHARS,
  type RunnerCommand,
  type RunnerScriptStep,
} from '@app/protocol';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { FAKE_MCP_LIST_PROMPT, FakeAgentDriver } from '../src/drivers/fake-agent-driver.js';
import type { DriverSessionContext } from '../src/drivers/agent-driver.js';
import { EVENTS_FILE, STATE_FILE, SessionStore, sessionsRoot } from '../src/store/session-store.js';
import {
  attachCommand,
  expectCompleteLog,
  Harness,
  promptCommand,
  TEST_SPEED,
  waitFor,
} from './helpers.js';

let h: Harness;
let sessionId: string;

beforeEach(async () => {
  h = await Harness.create();
  sessionId = randomUUID();
});

afterEach(async () => {
  await h.cleanup();
});

const step = (title: string, command: string): RunnerScriptStep => ({
  title,
  command,
  timeLimitMinutes: 1,
});

function settings(setup: RunnerScriptStep[], cleanup: RunnerScriptStep[] = []): RunnerCommand {
  return { ...attachCommand(sessionId), scripts: { setup, cleanup } };
}

function cue(command: string): Extract<RunnerCommand, { kind: 'session.run_script' }> {
  return {
    sessionId,
    commandId: randomUUID(),
    kind: 'session.run_script',
    cueId: randomUUID(),
    title: 'Run a command',
    command,
    timeLimitMinutes: 30,
  };
}

function detach(reason = 'stopped'): void {
  h.server.sendCommand({
    sessionId,
    commandId: randomUUID(),
    kind: 'session.detach',
    reason,
  });
}

function environment(variables: Array<{ name: string; value: string }> = []): void {
  h.storage.environmentHandler = (_sessionId, { requestId }) => ({
    status: 200,
    body: { requestId, variables },
  });
}

it('inherits the sandbox environment for Setup, Cleanup and command cues without runner internals', async () => {
  vi.stubEnv('HOME', h.dataDir);
  vi.stubEnv('PATH', `${join(h.dataDir, 'bin')}:${process.env.PATH ?? ''}`);
  vi.stubEnv('USER', 'sandbox-agent');
  vi.stubEnv('LC_ALL', 'C');
  vi.stubEnv('PROJECT_MODE', 'base');
  vi.stubEnv('ORCH_RUNNER_TOKEN', randomUUID());
  vi.stubEnv('OPENAI_API_KEY', randomUUID());
  vi.stubEnv('ORCH_DATA_DIR', h.dataDir);
  try {
    environment([{ name: 'PROJECT_MODE', value: 'local' }]);
    const inspect = [
      'test -n "$HOME" && test "${PATH%%:*}" = "$HOME/bin"',
      'test "$USER" = sandbox-agent && test "$LC_ALL" = C && test "$PROJECT_MODE" = local',
      'test -z "${ORCH_RUNNER_TOKEN+x}${OPENAI_API_KEY+x}${ORCH_DATA_DIR+x}"',
      `test "$ORCH_SESSION_ID" = "${sessionId}" && test -S "$ORCH_RUNNER_SOCKET"`,
    ].join(' && ');
    await h.startRunner();
    h.server.sendCommand(settings([step('Setup', inspect)], [step('Cleanup', inspect)]));
    expect((await h.nth(sessionId, 'script.finished')).payload.outcome).toBe('succeeded');
    await h.nth(sessionId, 'session.ready');

    h.server.sendCommand(cue(inspect));
    expect((await h.nth(sessionId, 'script.finished', 2)).payload.outcome).toBe('succeeded');

    detach();
    expect((await h.nth(sessionId, 'script.finished', 3)).payload.outcome).toBe('succeeded');
    await h.nth(sessionId, 'session.detached');
  } finally {
    vi.unstubAllEnvs();
  }
});

it('runs Setup before the fake agent, passes the environment without persisting it and runs Cleanup after close', async () => {
  const multiline = `${randomUUID()}\n${randomUUID()}`;
  environment([
    { name: 'PROJECT_VALUE', value: multiline },
    { name: 'EMPTY_VALUE', value: '' },
  ]);
  const checkEnvironment = vi.fn<(ctx: DriverSessionContext) => void>();
  const agentClosed = vi.fn();
  await h.startRunner({
    driverFactory: () => ({
      id: 'fake',
      async startSession(ctx) {
        checkEnvironment(ctx);
        expect(await readFile(join(ctx.workdir, 'phase'), 'utf8')).toBe('setup\nsecond\n');
        const session = await new FakeAgentDriver(TEST_SPEED).startSession(ctx);
        return Object.assign(session, {
          close: () => {
            agentClosed();
            return Promise.resolve();
          },
        });
      },
    }),
  });
  const command = String.raw`  printf '<%s>' keep\ `;
  h.server.sendCommand(
    settings(
      [
        step(
          'Install',
          [
            'if read -r line; then exit 31; fi',
            'test . -ef "$ORCH_WORKTREE" && test . -ef "$ORCH_PROJECT_ROOT" || exit 32',
            'test -z "$ORCH_BRANCH" && test -z "${ORCH_RUNNER_TOKEN+x}${EMPTY_VALUE+x}" || exit 33',
            'printf "setup\\n" > phase',
            'printf "first: "; printf "%s" "$PROJECT_VALUE" >&2; printf " :last"',
          ].join('\n'),
        ),
        step('Check', 'printf "second\\n" >> phase\n' + command),
      ],
      [
        step('Fails', 'printf "cleanup failure\\n"; exit 9'),
        step('Continues', 'printf "%s" "$PROJECT_VALUE"; printf "cleanup\\n" >> phase'),
      ],
    ),
  );
  const first = await h.nth(sessionId, 'script.finished');
  const second = await h.nth(sessionId, 'script.finished', 2);
  expect(first.payload).toMatchObject({ outcome: 'succeeded', output: 'first: [redacted] :last' });
  expect(second.payload).toMatchObject({ outcome: 'succeeded', output: '<keep >' });
  const ready = await h.nth(sessionId, 'session.ready');
  expect(checkEnvironment).toHaveBeenCalledOnce();
  expect(checkEnvironment.mock.calls[0]?.[0].env?.PROJECT_VALUE === multiline).toBe(true);
  expect(checkEnvironment.mock.calls[0]?.[0].env?.EMPTY_VALUE).toBeUndefined();
  expect(process.env.PROJECT_VALUE).toBeUndefined();
  expect(h.storage.hellos[0]?.capabilities).toEqual(
    expect.arrayContaining(['scripts', 'environment']),
  );
  expect(h.storage.environmentRequests).toHaveLength(1);
  expect(h.storage.environmentRequests[0]).toMatchObject({ sessionId, authorized: true });
  expect(second.seq).toBeLessThan(ready.seq);
  expect((await h.nth(sessionId, 'script.started', 2)).payload.command.endsWith(command)).toBe(
    true,
  );

  detach();
  const detached = await h.nth(sessionId, 'session.detached');
  expect(agentClosed).toHaveBeenCalledOnce();
  const events = expectCompleteLog(h.storage, sessionId);
  expect(events.at(-1)).toEqual(detached);
  expect(
    h.storage
      .ofType(sessionId, 'script.finished')
      .slice(2)
      .map(({ payload }) => [payload.outcome, payload.exitCode, payload.output]),
  ).toEqual([
    ['failed', 9, 'cleanup failure\n'],
    ['succeeded', 0, '[redacted]'],
  ]);
  expect(await readFile(join(h.dataDir, 'workspace', 'phase'), 'utf8')).toBe(
    'setup\nsecond\ncleanup\n',
  );
  const sessionDir = join(sessionsRoot(h.dataDir), sessionId);
  const persisted = [
    JSON.stringify(events),
    await readFile(join(sessionDir, STATE_FILE), 'utf8'),
    await readFile(join(sessionDir, EVENTS_FILE), 'utf8'),
  ].join('\n');
  for (const fragment of multiline.split('\n')) expect(persisted.includes(fragment)).toBe(false);
});

it('preserves a failed Setup across restart and cancels queued prompts on failure detach', async () => {
  environment();
  const first = await h.startRunner();
  h.server.sendCommand(settings([step('Broken install', 'exit 7'), step('Skip me', 'exit 0')]));
  const failure = await h.nth(sessionId, 'agent.error');
  expect(failure.payload).toMatchObject({ code: 'setup_failed', fatal: true });
  expect(failure.payload.message).toContain('Broken install');
  const tooEarly = cue('exit 0');
  h.server.sendCommand(tooEarly);
  await waitFor(
    () => h.storage.commands.get(tooEarly.commandId)?.status === 'rejected',
    'cue rejection',
  );
  await h.stopRunner(first);
  await h.startRunner();
  const queued = promptCommand(sessionId);
  h.server.sendCommand(queued);
  await h.nth(sessionId, 'user.message');
  detach('driver_failed');
  expect((await h.nth(sessionId, 'prompt.cancelled')).payload).toEqual({
    commandId: queued.commandId,
    reason: 'detached',
  });
  expect((await h.nth(sessionId, 'session.detached')).payload.reason).toBe('driver_failed');
  expect(h.storage.ofType(sessionId, 'agent.error')).toEqual([failure]);
  expect(h.storage.ofType(sessionId, 'turn.started')).toHaveLength(0);
  expect(h.storage.ofType(sessionId, 'script.started')).toHaveLength(1);
  expect(h.storage.ofType(sessionId, 'session.ready')).toHaveLength(0);
});

it('retries a refused environment fetch and starts neither Setup nor the agent', async () => {
  h.storage.environmentHandler = (_session, { requestId }) => ({
    status: 404,
    body: {
      code: 'not_found',
      requestId,
      statusCode: 404,
      error: 'Not Found',
      message: 'Session unavailable',
    },
  });
  await h.startRunner();
  h.server.sendCommand(settings([step('Install', 'exit 0')]));
  expect((await h.nth(sessionId, 'agent.error')).payload).toMatchObject({
    code: 'environment_unavailable',
    fatal: true,
  });
  const requests = h.storage.environmentRequests;
  expect(requests).toHaveLength(MAX_RUNNER_ENVIRONMENT_ATTEMPTS);
  expect(new Set(requests.map(({ body }) => body.requestId)).size).toBe(
    MAX_RUNNER_ENVIRONMENT_ATTEMPTS,
  );
  expect(h.storage.ofType(sessionId, 'script.started')).toHaveLength(0);
  expect(h.storage.ofType(sessionId, 'session.ready')).toHaveLength(0);
});

it('still attaches to a server predating the environment endpoint', async () => {
  await h.startRunner();
  await h.attach(sessionId);
  expect(h.storage.environmentRequests).toHaveLength(1);
  expect(h.storage.ofType(sessionId, 'agent.error')).toEqual([]);
});

it('re-fetches the environment and reruns the interrupted Setup step only', async () => {
  const attempts = join(h.dataDir, 'workspace', 'attempts');
  const completed = join(h.dataDir, 'workspace', 'completed');
  environment([{ name: 'BLOCK_SETUP', value: 'yes' }]);
  const first = await h.startRunner();
  h.server.sendCommand(
    settings(
      [
        step('Completed once', 'printf "one\\n" >> completed'),
        step(
          'Interrupted',
          'printf "attempt\\n" >> attempts\nif [ -n "$BLOCK_SETUP" ]; then exec sleep 300; fi',
        ),
      ],
      [step('Ordinary detach only', 'touch cleanup')],
    ),
  );
  await h.nth(sessionId, 'script.started', 2);
  await waitFor(
    () =>
      stat(attempts).then(
        () => true,
        () => false,
      ),
    'Setup process to start',
  );
  await h.stopRunner(first);

  environment();
  const second = await h.startRunner();
  await h.nth(sessionId, 'session.ready');
  expect(await readFile(completed, 'utf8')).toBe('one\n');
  expect(await readFile(attempts, 'utf8')).toBe('attempt\nattempt\n');
  const starts = h.storage.ofType(sessionId, 'script.started');
  const finishes = h.storage.ofType(sessionId, 'script.finished');
  expect(finishes.map(({ payload }) => payload.outcome)).toEqual([
    'succeeded',
    'interrupted',
    'succeeded',
  ]);
  expect(finishes[1]?.payload.runId).toBe(starts[1]?.payload.runId);
  expect(finishes[1]!.seq).toBeLessThan(starts[2]!.seq);
  expect(starts[2]?.payload.origin).toEqual({ kind: 'setup', stepIndex: 1, stepCount: 2 });

  await h.stopRunner(second);
  const start = vi.fn();
  await h.startRunner({
    driverFactory: () => ({
      id: 'fake',
      startSession(ctx) {
        start();
        return new FakeAgentDriver(TEST_SPEED).startSession(ctx);
      },
    }),
  });
  await waitFor(() => start.mock.calls.length === 1, 'restarted agent');
  expect(h.storage.environmentRequests).toHaveLength(3);
  expect(h.storage.ofType(sessionId, 'script.started')).toHaveLength(3);
});

it('runs Cleanup when detaching a deferred member after a shared wake', async () => {
  const addressed = randomUUID();
  environment();
  const runner = await h.startRunner();
  await h.attach(addressed);
  h.server.sendCommand({
    ...attachCommand(sessionId),
    sharedWorkspace: true,
    scripts: {
      setup: [],
      cleanup: [step('Cleanup', 'test "$CLEANUP_MODE" = wake && touch cleanup')],
    },
  });
  const { workdir } = (await h.nth(sessionId, 'session.ready')).payload;
  await h.nth(sessionId, 'agent.models');
  h.server.sendCommand({
    kind: 'sandbox.sleep',
    sessionId: addressed,
    sessionIds: [addressed, sessionId],
    commandId: randomUUID(),
  });
  await Promise.all([h.nth(addressed, 'session.sleeping'), h.nth(sessionId, 'session.sleeping')]);
  await h.stopRunner(runner);

  environment([{ name: 'CLEANUP_MODE', value: 'wake' }]);
  const wakeAttemptId = randomUUID();
  await h.startRunner({ config: { wakeAttemptId, wakeSessionId: addressed } });
  expect((await h.nth(addressed, 'session.resume_result')).payload).toEqual({
    attemptId: wakeAttemptId,
    error: null,
  });
  const environmentFetches = () =>
    h.storage.environmentRequests.filter((request) => request.sessionId === sessionId);
  expect(environmentFetches()).toHaveLength(1);

  detach();
  const detached = await h.nth(sessionId, 'session.detached');
  const [started] = h.storage.ofType(sessionId, 'script.started');
  expect(started?.payload.origin).toEqual({ kind: 'cleanup', stepIndex: 0, stepCount: 1 });
  const finished = await h.nth(sessionId, 'script.finished');
  expect(finished.payload.outcome).toBe('succeeded');
  expect(finished.seq).toBeLessThan(detached.seq);
  await expect(stat(join(workdir, 'cleanup'))).resolves.toBeDefined();
  expect(environmentFetches()).toHaveLength(2);
  expect(h.storage.ofType(sessionId, 'session.resume_result')).toHaveLength(0);
});

it('serializes, stops and deduplicates cues, and bounds their output before delivery', async () => {
  environment();
  await h.startRunner();
  await h.attach(sessionId);
  const running = cue('exec sleep 300');
  h.server.sendCommand(running);
  const started = await h.nth(sessionId, 'script.started');
  expect(started.payload.origin).toEqual({
    kind: 'cue',
    commandId: running.commandId,
    cueId: running.cueId,
  });
  const other = cue('exit 0');
  h.server.sendCommand(other);
  await waitFor(
    () => h.storage.commands.get(other.commandId)?.status === 'rejected',
    'overlap rejection',
  );
  const stop = {
    sessionId,
    commandId: randomUUID(),
    kind: 'session.stop_script' as const,
    scriptCommandId: running.commandId,
  };
  h.server.sendCommand(stop);
  expect((await h.nth(sessionId, 'script.finished')).payload).toMatchObject({
    runId: started.payload.runId,
    outcome: 'stopped',
  });
  const lateStop = { ...stop, commandId: randomUUID() };
  h.server.sendCommand(lateStop);
  await waitFor(
    () => h.storage.commands.get(lateStop.commandId)?.status === 'rejected',
    'late stop rejection',
  );
  h.server.sendCommand(running);
  const output = cue(`printf "%${String(MAX_SCRIPT_OUTPUT_CHARS + 4096)}s" x; printf :end`);
  h.server.sendCommand(output);
  const finished = await h.nth(sessionId, 'script.finished', 2);
  expect(finished.payload).toMatchObject({ outcome: 'succeeded', truncated: true, blobKey: null });
  expect(finished.payload.output.length).toBe(MAX_SCRIPT_OUTPUT_CHARS);
  expect(finished.payload.output.startsWith('[earlier output dropped by the runner]\n')).toBe(true);
  expect(finished.payload.output.endsWith('x:end')).toBe(true);
  expect(h.storage.ofType(sessionId, 'script.started')).toHaveLength(2);
  expect(h.storage.ofType(sessionId, 'tool.result')).toHaveLength(0);
  expectCompleteLog(h.storage, sessionId);
});

it('rejects a command cue whose start cannot be written to the event log', async () => {
  environment();
  await h.startRunner();
  await h.attach(sessionId);

  // eslint-disable-next-line @typescript-eslint/unbound-method -- called with the store as `this`
  const append = SessionStore.prototype.append;
  const spy = vi.spyOn(SessionStore.prototype, 'append').mockImplementation(function (
    this: SessionStore,
    event,
  ) {
    if (event.type === 'script.started') return Promise.reject(new Error('synthetic ENOSPC'));
    return append.call(this, event);
  });
  try {
    const command = cue('exit 0');
    h.server.sendCommand(command);
    await waitFor(() => h.storage.environmentRequests.length === 2, 'session reload');
    expect(h.storage.commands.get(command.commandId)).toMatchObject({
      status: 'rejected',
      rejectMessage: 'Could not record the command cue start',
    });
    expect(h.storage.ofType(sessionId, 'script.started')).toHaveLength(0);
  } finally {
    spy.mockRestore();
  }
});

it('closes a running cue on restart without running it again', async () => {
  environment();
  const first = await h.startRunner();
  await h.attach(sessionId);
  const command = cue('printf "once\\n" >> cue-runs; exec sleep 300');
  h.server.sendCommand(command);
  const started = await h.nth(sessionId, 'script.started');
  const marker = join(h.dataDir, 'workspace', 'cue-runs');
  await waitFor(
    () =>
      stat(marker).then(
        () => true,
        () => false,
      ),
    'cue to start',
  );
  await h.stopRunner(first);
  await h.startRunner();
  expect((await h.nth(sessionId, 'script.finished')).payload).toMatchObject({
    runId: started.payload.runId,
    outcome: 'interrupted',
  });
  h.server.sendCommand(command);
  expect(await readFile(marker, 'utf8')).toBe('once\n');
  expect(h.storage.ofType(sessionId, 'script.started')).toHaveLength(1);
});

it('finishes interrupted Cleanup on reload without replaying it or starting later steps', async () => {
  environment();
  const first = await h.startRunner();
  h.server.sendCommand(
    settings(
      [],
      [
        step('Interrupted', 'touch cleanup-start; exec sleep 300'),
        step('Skip after restart', 'touch cleanup-next'),
      ],
    ),
  );
  await h.nth(sessionId, 'session.ready');
  detach();
  const started = await h.nth(sessionId, 'script.started');
  const workspace = join(h.dataDir, 'workspace');
  await waitFor(
    () =>
      stat(join(workspace, 'cleanup-start')).then(
        () => true,
        () => false,
      ),
    'Cleanup process to start',
  );
  await h.stopRunner(first);
  await h.startRunner();
  expect((await h.nth(sessionId, 'script.finished')).payload).toMatchObject({
    runId: started.payload.runId,
    outcome: 'interrupted',
  });
  await h.nth(sessionId, 'session.detached');
  expect(h.storage.ofType(sessionId, 'script.started')).toHaveLength(1);
  expect(h.storage.environmentRequests).toHaveLength(1);
  expectCompleteLog(h.storage, sessionId);
});

it('delivers the project MCP declarations to the fake driver without listing values', async () => {
  const value = randomUUID();
  h.storage.environmentHandler = (_session, { requestId }) => ({
    status: 200,
    body: {
      requestId,
      variables: [{ name: 'MCP_AUTH', value }],
      mcpServers: [
        { name: 'local', type: 'stdio', command: 'fixture-does-not-exist' },
        {
          name: 'remote',
          type: 'http',
          url: 'https://tools.example.test/mcp',
          headers: [{ name: 'X-Auth', from: 'MCP_AUTH' }],
        },
      ],
    },
  });
  await h.startRunner();
  await h.attach(sessionId);
  h.server.sendCommand({ ...promptCommand(sessionId), text: FAKE_MCP_LIST_PROMPT });
  await h.nth(sessionId, 'turn.completed', 1);
  expect(h.storage.environmentRequests[0]?.body.includeMcp).toBe(true);
  expect(
    h.storage
      .ofType(sessionId, 'assistant.delta')
      .map(({ payload }) => payload.text)
      .join(''),
  ).toBe('local\nremote');
  expect(JSON.stringify(h.storage.list(sessionId))).not.toContain(value);
});
