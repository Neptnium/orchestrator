import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import {
  MAX_ORCHESTRATOR_MESSAGE_LENGTH,
  OrchestratorToolResultSchema,
  type ApprovalMode,
  type OrchestratorToolResult,
  type OrchestratorWorker,
  type SessionRole,
} from '@app/protocol';
import { afterEach, beforeEach, expect, inject, it } from 'vitest';
import { FAKE_ORCHESTRATOR_FLOW_MARKER } from '../src/orchestrator/fake-flow.js';
import { Runner } from '../src/runner.js';
import { agentToolEnvironment, toolPaths } from '../src/tools/install.js';
import { attachCommand, Harness, permissionCommand, promptCommand, waitFor } from './helpers.js';

const exec = promisify(execFile);
let harness: Harness;
let sessionId: string;
let worker: OrchestratorWorker;

beforeEach(async () => {
  harness = await Harness.create();
  sessionId = randomUUID();
  worker = {
    sessionId: randomUUID(),
    name: 'fake-worker',
    title: 'Fake worker',
    driver: 'fake',
    model: null,
    effort: null,
    approvalMode: 'auto',
    status: 'running',
    activity: 'idle',
    branch: 'test/fake-worker',
    pullRequest: null,
    spawnedByCaller: true,
    archived: false,
    createdAt: new Date().toISOString(),
    lastActivityAt: null,
  };
});

afterEach(async () => harness.cleanup());

async function attach(
  id = sessionId,
  approvalMode: ApprovalMode = 'auto',
  role: SessionRole = 'orchestrator',
): Promise<void> {
  harness.server.sendCommand({ ...attachCommand(id), role, approvalMode });
  await harness.nth(id, 'session.ready');
}

async function command(subcommand: string, args: string[] = [], id = sessionId) {
  const paths = toolPaths(harness.dataDir, { toolsPath: inject('toolsPath') });
  const env = agentToolEnvironment(paths, id);
  try {
    const { stdout } = await exec('orch-worker', [subcommand, ...args], {
      env: { ...process.env, ...env },
    });
    return { exitCode: 0, output: stdout };
  } catch (error) {
    const failure = error as { code?: number; stderr?: string };
    if (failure.code === undefined || !failure.stderr) throw error;
    return { exitCode: failure.code, output: failure.stderr };
  }
}

function result(output: string): OrchestratorToolResult {
  return OrchestratorToolResultSchema.parse(JSON.parse(output));
}

it('runs the scripted flow over the command wrappers, applying approvals and recording the spawn', async () => {
  const runner = new Runner({
    config: harness.config(),
    git: { tools: { toolsPath: inject('toolsPath') } },
  });
  await runner.start();
  try {
    await waitFor(() => harness.server.welcomedCount === 1, 'runner welcome');
    await attach(sessionId, 'approve_for_me');
    expect(harness.storage.hellos[0]?.capabilities).toEqual(
      expect.arrayContaining(['orchestrator.tools', 'orchestrator.prompts', 'redaction.stream']),
    );
    const commandId = randomUUID();
    harness.storage.orchestratorHandler = (message, send) => {
      let answer: OrchestratorToolResult;
      switch (message.request.op) {
        case 'list_workers':
          answer = {
            status: 'ok',
            response: { op: 'list_workers', workers: [], truncated: false },
          };
          break;
        case 'create_worker':
          answer = { status: 'ok', response: { op: 'create_worker', worker } };
          break;
        case 'message_worker':
          answer = { status: 'ok', response: { op: 'message_worker', worker, commandId } };
          break;
        default:
          throw new Error('Unexpected fake flow operation');
      }
      send({
        type: 'orchestrator.response',
        requestId: message.requestId,
        sessionId,
        result: answer,
      });
    };
    const prompt = promptCommand(sessionId, FAKE_ORCHESTRATOR_FLOW_MARKER);
    harness.server.sendCommand(prompt);
    const create = await harness.nth(sessionId, 'permission.requested', 2);
    expect(create.payload.title).toBe('create_worker');
    expect(harness.storage.orchestratorRequests.map(({ request }) => request.op)).toEqual([
      'list_workers',
    ]);
    harness.server.sendCommand(permissionCommand(sessionId, create.payload.requestId, 'allow'));
    const message = await harness.nth(sessionId, 'permission.requested', 3);
    expect(message.payload.title).toBe('message_worker');
    harness.server.sendCommand(permissionCommand(sessionId, message.payload.requestId, 'allow'));
    const completed = await harness.nth(sessionId, 'turn.completed');
    const calls = harness.storage.orchestratorRequests;
    expect(calls.map(({ request }) => request.op)).toEqual([
      'list_workers',
      'create_worker',
      'message_worker',
    ]);
    expect(calls[2]?.request).toEqual({
      op: 'message_worker',
      workerSessionId: worker.sessionId,
      text: 'Report what you found',
    });
    expect(
      harness.storage.ofType(sessionId, 'permission.resolved').map(({ payload }) => payload.source),
    ).toEqual(['approval_mode', 'user', 'user']);
    expect(
      harness.storage.ofType(sessionId, 'worker.spawned').map(({ payload }) => payload),
    ).toEqual([
      expect.objectContaining({
        requestId: calls[1]?.requestId,
        workerSessionId: worker.sessionId,
        turnId: completed.payload.turnId,
      }),
    ]);
    expect(
      harness.storage
        .ofType(sessionId, 'assistant.delta')
        .map(({ payload }) => payload.text)
        .join(''),
    ).toContain('sent it a follow-up');
  } finally {
    await runner.stop();
  }
});

it('gives usage for every subcommand and checks role and protocol limits before sending', async () => {
  await harness.startRunner();
  expect(harness.storage.hellos[0]?.capabilities).not.toContain('redaction.stream');
  await attach();
  const stop = await command('stop', ['--worker', worker.sessionId]);
  expect(result(stop.output)).toMatchObject({ error: { code: 'forbidden' } });
  for (const subcommand of ['list', 'create', 'send', 'stop', 'output']) {
    const help = await command(subcommand, ['--help']);
    expect(help.exitCode).toBe(0);
    expect(help.output).toContain(`Usage: orch-worker ${subcommand}`);
  }
  const workerId = randomUUID();
  await attach(workerId, 'auto_approve', 'worker');
  const refused = await command('list', [], workerId);
  expect(refused.exitCode).toBe(1);
  expect(result(refused.output)).toMatchObject({
    error: {
      code: 'forbidden',
      message: "Only the project's orchestrator session can manage workers.",
    },
  });
  for (const call of [
    command('create', [
      '--title',
      'Task',
      '--prompt',
      'x'.repeat(MAX_ORCHESTRATOR_MESSAGE_LENGTH + 1),
    ]),
    command('send', ['--worker', 'invalid', '--text', 'Write a test']),
    command('output', ['--worker', worker.sessionId, '--max-chars', '50001']),
    command('list', ['--request-id', 'invalid']),
  ]) {
    const answer = await call;
    expect(answer.exitCode).toBe(2);
    expect(result(answer.output)).toMatchObject({ error: { code: 'invalid_request' } });
  }
  expect(harness.storage.orchestratorRequests).toEqual([]);
});

it('prints output omission, server refusals and operation mismatches as structured results', async () => {
  await harness.startRunner();
  await attach(sessionId, 'auto_approve');
  harness.storage.orchestratorHandler = ({ requestId, request }, send) => {
    const result: OrchestratorToolResult =
      request.op === 'read_worker_output'
        ? {
            status: 'ok',
            response: {
              op: 'read_worker_output',
              worker,
              entries: [],
              truncated: true,
              textOmitted: true,
            },
          }
        : request.op === 'stop_worker'
          ? { status: 'error', error: { code: 'not_found', message: 'Worker not found' } }
          : { status: 'ok', response: { op: 'stop_worker', worker } };
    send({ type: 'orchestrator.response', requestId, sessionId, result });
  };
  expect(result((await command('output', ['--worker', worker.sessionId])).output)).toMatchObject({
    response: { textOmitted: true, truncated: true },
  });
  expect(harness.storage.orchestratorRequests[0]?.request).toMatchObject({ maxChars: 12000 });
  expect(result((await command('stop', ['--worker', worker.sessionId])).output)).toMatchObject({
    error: { code: 'not_found', message: 'Worker not found' },
  });
  expect(result((await command('list', ['--include-archived'])).output)).toMatchObject({
    error: { code: 'internal' },
  });
  expect(harness.storage.orchestratorRequests[2]?.request).toMatchObject({ includeArchived: true });
});

it('retries the same call after a restart and records one worker and one timeline event', async () => {
  const runner = await harness.startRunner();
  await attach();
  const requestId = randomUUID();
  const args = [
    '--title',
    worker.title,
    '--prompt',
    'Inspect the workspace',
    '--request-id',
    requestId,
  ];
  const stored = new Map<string, OrchestratorToolResult>();
  harness.storage.orchestratorHandler = (message, send) => {
    const key = `${message.sessionId}/${message.requestId}`;
    const previous = stored.get(key);
    if (previous === undefined) {
      stored.set(key, { status: 'ok', response: { op: 'create_worker', worker } });
      return; // Server acted, but the reply never went out.
    }
    send({
      type: 'orchestrator.response',
      requestId: message.requestId,
      sessionId: message.sessionId,
      result: previous,
    });
  };
  const interrupted = command('create', args);
  await waitFor(() => stored.size === 1, 'server to persist the creation');
  await runner.stop();
  expect(JSON.parse((await interrupted).output)).toMatchObject({
    requestId,
    error: { code: 'server_unavailable' },
  });
  const second = await harness.startRunner();
  const answer = await command('create', args);
  expect(result(answer.output)).toEqual(stored.get(`${sessionId}/${requestId}`));
  await harness.nth(sessionId, 'worker.spawned');
  await second.stop();
  await harness.startRunner();
  expect(await command('create', args)).toEqual(answer);
  expect(harness.storage.orchestratorRequests.map((call) => call.requestId)).toEqual([
    requestId,
    requestId,
    requestId,
  ]);
  expect(stored.size).toBe(1);
  expect(harness.storage.ofType(sessionId, 'worker.spawned')).toHaveLength(1);
});

it('preserves both orchestrator-related prompt sources in the timeline', async () => {
  await harness.startRunner();
  await attach();
  await attach(worker.sessionId, 'auto', 'worker');
  const orchestrator = { kind: 'orchestrator', sessionId } as const;
  const waiting = {
    kind: 'worker_waiting',
    sessionId: worker.sessionId,
    title: worker.title,
    reason: 'needs_input',
    notificationId: null,
  } as const;
  harness.server.sendCommand({
    ...promptCommand(worker.sessionId, 'Inspect the workspace'),
    source: orchestrator,
  });
  harness.server.sendCommand({
    ...promptCommand(sessionId, 'Review the worker status'),
    source: waiting,
  });
  expect((await harness.nth(worker.sessionId, 'user.message')).payload).toMatchObject({
    source: orchestrator,
    text: 'Inspect the workspace',
  });
  expect((await harness.nth(sessionId, 'user.message')).payload).toMatchObject({
    source: waiting,
    text: 'Review the worker status',
  });
});
