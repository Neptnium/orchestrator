import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import type { OrchestratorToolResponse, OrchestratorWorker } from '@app/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createLogger } from '../log.js';
import { FAKE_ORCHESTRATOR_FLOW_MARKER } from '../orchestrator/fake-flow.js';
import type { DriverEvent, PermissionDecision, PermissionRequest } from './agent-driver.js';
import { ClaudeCodeDriver } from './claude-code-driver.js';
import { CodexDriver } from './codex-driver.js';
import { FakeAgentDriver } from './fake-agent-driver.js';
import { createDriver } from './registry.js';

let workdir: string;

beforeEach(async () => {
  workdir = await mkdtemp(join(tmpdir(), 'orch-fake-driver-'));
  await writeFile(join(workdir, 'README.md'), '# demo\n');
});

afterEach(async () => {
  await rm(workdir, { recursive: true, force: true });
});

// Runs one fake turn with a scripted permission answer.
async function runFakeTurn(
  answer: (request: PermissionRequest) => Promise<PermissionDecision>,
  controller = new AbortController(),
) {
  const driver = createDriver('fake', { fakeSpeed: 0.01, dataDir: workdir });
  const session = await driver.startSession({
    sessionId: 's',
    workdir,
    log: createLogger('silent'),
  });
  const events: DriverEvent[] = [];
  const requests: PermissionRequest[] = [];
  const result = session.runTurn({
    turnId: 't-1',
    text: 'Please do something useful with this repository',
    signal: controller.signal,
    emit: (event) => events.push(event),
    requestPermission: (request) => {
      requests.push(request);
      return answer(request);
    },
  });
  return { result, events, requests, close: () => session.close() };
}

describe('FakeAgentDriver', () => {
  it('lists the workspace, runs echo when allowed and ends the turn', async () => {
    const run = await runFakeTurn(() => Promise.resolve({ decision: 'allow', optionId: 'allow' }));
    await expect(run.result).resolves.toMatchObject({ stopReason: 'end_turn' });
    const plans = run.events.filter((event) => event.type === 'plan.updated');
    expect(plans.map((event) => event.payload.entries.map((entry) => entry.status))).toEqual([
      ['in_progress', 'pending'],
      ['completed', 'in_progress'],
      ['completed', 'completed'],
    ]);
    expect(run.events.find((event) => event.type === 'tool.updated')?.payload).toMatchObject({
      toolCallId: 't-1-c1',
      title: 'List files in the workspace',
    });
    const tools = run.events.filter(
      (event) => event.type === 'tool.call' || event.type === 'tool.result',
    );
    expect(tools.map((event) => event.type)).toEqual([
      'tool.call',
      'tool.result',
      'tool.call',
      'tool.result',
    ]);
    expect(tools[0]!.payload).toMatchObject({
      name: 'list_files',
      kind: 'read',
      input: { path: '.' },
    });
    expect(tools[1]!.payload).toMatchObject({ status: 'completed', output: 'README.md' });
    expect(tools[2]!.payload).toMatchObject({ name: 'run_command', kind: 'execute' });
    expect(tools[3]!.payload).toMatchObject({
      status: 'completed',
      output: 'hello from the sandbox\n',
      exitCode: 0,
    });
    expect(run.requests).toHaveLength(1);
    expect(run.requests[0]!.options.map((option) => option.kind)).toEqual([
      'allow_once',
      'reject_once',
    ]);
    const first = run.events.filter(
      (event) => event.type === 'assistant.delta' && event.payload.messageId === 't-1-m1',
    );
    expect(first).toHaveLength(8);
    expect(first.map((event) => (event.payload as { text: string }).text).join('')).toBe(
      "You asked: Please do something useful with this repository. I'll look at the workspace first.",
    );
    await run.close();
  });

  it('skips the command when denied', async () => {
    const run = await runFakeTurn(() => Promise.resolve({ decision: 'deny', optionId: 'deny' }));
    await expect(run.result).resolves.toMatchObject({ stopReason: 'end_turn' });
    const results = run.events.filter((event) => event.type === 'tool.result');
    expect(results[1]!.payload).toMatchObject({
      status: 'failed',
      output: 'Permission denied by the user',
    });
  });

  it('stops promptly when the signal aborts', async () => {
    const controller = new AbortController();
    const run = await runFakeTurn(
      () => new Promise(() => undefined), // never answered
      controller,
    );
    setTimeout(() => {
      controller.abort();
    }, 20);
    await expect(run.result).rejects.toThrow();
  });

  it('reports an account snapshot only when the test supplies one', async () => {
    const events: DriverEvent[] = [];
    const ctx = {
      sessionId: 's',
      workdir,
      log: createLogger('silent'),
      emit: (event: DriverEvent) => events.push(event),
    };
    const normal = await new FakeAgentDriver(0).startSession(ctx);
    expect(events).toEqual([]);
    await normal.close();
    const usage = { accountLabel: 'test account', planLabel: null, meters: [] };
    const scripted = await new FakeAgentDriver(0, usage).startSession(ctx);
    expect(events).toEqual([{ type: 'usage.updated', payload: { driver: 'fake', ...usage } }]);
    await scripted.close();
  });

  it('waits for an orchestrator command as long as it takes, unlike its git commands', async () => {
    // create_worker answers late, as when the user takes time to approve it
    // (`approve_for_me`): the git commands' deadline must not cut it.
    const bin = join(workdir, 'bin');
    await mkdir(bin);
    const worker: OrchestratorWorker = {
      sessionId: randomUUID(),
      name: 'fake-worker',
      title: 'Fake worker',
      driver: 'fake',
      model: null,
      effort: null,
      approvalMode: 'approve_for_me',
      status: 'running',
      activity: 'idle',
      branch: 'test/fake-worker',
      pullRequest: null,
      spawnedByCaller: true,
      archived: false,
      createdAt: new Date().toISOString(),
      lastActivityAt: null,
    };
    const responses: OrchestratorToolResponse[] = [
      { op: 'list_workers', workers: [], truncated: false },
      { op: 'create_worker', worker },
      { op: 'message_worker', worker, commandId: randomUUID() },
    ];
    const [list, create, send] = responses.map((response) =>
      JSON.stringify({ requestId: randomUUID(), status: 'ok', response }),
    );
    await writeFile(
      join(bin, 'orch-worker'),
      `#!/bin/sh
case "$1" in
  list) cat <<'JSON'
${list}
JSON
    ;;
  create) sleep 1
    cat <<'JSON'
${create}
JSON
    ;;
  send) cat <<'JSON'
${send}
JSON
    ;;
  *) exit 2 ;;
esac
`,
      { mode: 0o755 },
    );
    const session = await new FakeAgentDriver(0, undefined, 200).startSession({
      sessionId: 's',
      workdir,
      env: { PATH: `${bin}${delimiter}${process.env.PATH ?? ''}` },
      log: createLogger('silent'),
    });
    const events: DriverEvent[] = [];
    const result = await session.runTurn({
      turnId: 't-1',
      text: FAKE_ORCHESTRATOR_FLOW_MARKER,
      signal: new AbortController().signal,
      emit: (event) => events.push(event),
      requestPermission: () => Promise.reject(new Error('The flow asks nothing itself')),
    });
    await session.close();
    expect(result.stopReason).toBe('end_turn');
    expect(
      events.flatMap((event) => (event.type === 'tool.result' ? [event.payload.status] : [])),
    ).toEqual(['completed', 'completed', 'completed']);
    expect(
      events.flatMap((event) => (event.type === 'assistant.delta' ? [event.payload.text] : [])),
    ).toEqual(['I listed the workers, created one, and sent it a follow-up.']);
  });

  it('registers the real drivers', () => {
    expect(createDriver('claude-code', { fakeSpeed: 1, dataDir: workdir })).toBeInstanceOf(
      ClaudeCodeDriver,
    );
    expect(createDriver('codex', { fakeSpeed: 1, dataDir: workdir })).toBeInstanceOf(CodexDriver);
  });
});
