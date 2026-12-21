import { describe, expect, it } from 'vitest';
import {
  consistentFilesChanged,
  DEFAULT_PLAN_ID,
  type EventBody,
  MAX_CHANGED_FILES,
  MAX_PLAN_ENTRIES,
  MAX_TOOL_PATHS,
  nextSessionStatus,
  parseEventPayload,
  parseRunnerMessage,
  parseServerMessage,
  parseSessionEvent,
  planProgress,
  RUNNER_CAPABILITIES,
  runningTasks,
  type SessionEvent,
  type SessionStatus,
} from './index.js';

const ID = '0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2e5f';
const ID2 = '3b4f6a1d-0000-4000-8000-000000000001';

describe('tool.call and tool.result details', () => {
  const call = {
    turnId: 't1',
    toolCallId: 'c1',
    name: 'Bash',
    title: 'ao session ls --project cctf-2',
    kind: 'execute',
    input: { command: 'ao session ls --project cctf-2', description: 'List sessions' },
  };

  it('keep a tool.call without the new fields as it is', () => {
    expect(parseEventPayload('tool.call', call)).toEqual(call);
  });

  it('accept command, description and paths on tool.call', () => {
    const detailed = {
      ...call,
      command: 'ao session ls --project cctf-2 2>&1 | head -12',
      description: 'List sessions',
      paths: [
        { path: '/tmp/cctf-iot.zEx8/r5.md', line: null },
        { path: 'src/a.ts', line: 12 },
      ],
    };
    expect(parseEventPayload('tool.call', detailed)).toEqual(detailed);
  });

  it.each([
    ['a path without text', { paths: [{ path: '', line: null }] }],
    ['a line 0', { paths: [{ path: 'a', line: 0 }] }],
    ['a path without line', { paths: [{ path: 'a' }] }],
    ['too many paths', { paths: Array(MAX_TOOL_PATHS + 1).fill({ path: 'a', line: null }) }],
    ['a command that is not text', { command: ['ls'] }],
  ])('reject a tool.call with %s', (_, change) => {
    expect(() => parseEventPayload('tool.call', { ...call, ...change })).toThrow();
  });

  it('accept partial tool.updated payloads, and refuse a kind change', () => {
    const update = { turnId: 't1', toolCallId: 'c1', title: 'Write r5.md' };
    expect(parseEventPayload('tool.updated', update)).toEqual(update);
    expect(parseEventPayload('tool.updated', { turnId: 't1', toolCallId: 'c1' })).toEqual({
      turnId: 't1',
      toolCallId: 'c1',
    });
    const full = {
      ...update,
      input: { file_path: '/tmp/r5.md' },
      command: 'c',
      description: 'd',
      paths: [{ path: '/tmp/r5.md', line: null }],
    };
    expect(parseEventPayload('tool.updated', full)).toEqual(full);
    // Unknown keys are stripped: a kind cannot be changed after the tool.call.
    expect(parseEventPayload('tool.updated', { ...update, kind: 'read' })).toEqual(update);
    expect(() => parseEventPayload('tool.updated', { turnId: 't1' })).toThrow();
  });

  it('accept exitCode and per-file line counts on tool.result, with the old defaults', () => {
    const result = {
      turnId: 't1',
      toolCallId: 'c1',
      status: 'completed',
      output: 'ok',
      exitCode: 0,
      files: [{ path: '/tmp/r5.md', added: 11, removed: 0 }],
    };
    expect(parseEventPayload('tool.result', result)).toEqual({
      ...result,
      truncated: false,
      blobKey: null,
    });
    expect(() => parseEventPayload('tool.result', { ...result, exitCode: 1.5 })).toThrow();
    expect(() =>
      parseEventPayload('tool.result', {
        ...result,
        files: [{ path: 'a', added: -1, removed: 0 }],
      }),
    ).toThrow();
    expect(() =>
      parseEventPayload('tool.result', { ...result, files: [{ path: 'a', added: 1 }] }),
    ).toThrow();
  });
});

describe('plan.updated', () => {
  const plan = {
    turnId: 't1',
    planId: DEFAULT_PLAN_ID,
    entries: [
      { content: 'Scaffold challenge directory', status: 'completed', priority: 'medium' },
      { content: 'Build the container image', status: 'in_progress', priority: null },
      { content: 'Open the PR', status: 'pending', priority: 'high' },
    ],
    explanation: null,
  };

  it('accepts a plan, an empty one (removed) and one outside a turn', () => {
    expect(parseEventPayload('plan.updated', plan)).toEqual(plan);
    expect(parseEventPayload('plan.updated', { ...plan, entries: [] }).entries).toEqual([]);
    expect(parseEventPayload('plan.updated', { ...plan, turnId: null }).turnId).toBeNull();
    expect(parseEventPayload('plan.updated', { ...plan, explanation: 'Why' }).explanation).toBe(
      'Why',
    );
  });

  it.each([
    ['an unknown status', { entries: [{ content: 'a', status: 'done', priority: null }] }],
    ['an unknown priority', { entries: [{ content: 'a', status: 'pending', priority: 'urgent' }] }],
    ['a step without priority', { entries: [{ content: 'a', status: 'pending' }] }],
    ['no plan id', { planId: '' }],
    ['no explanation', { explanation: undefined }],
    [
      'too many steps',
      {
        entries: Array(MAX_PLAN_ENTRIES + 1).fill({
          content: 'a',
          status: 'pending',
          priority: null,
        }),
      },
    ],
  ])('rejects %s', (_, change) => {
    expect(() => parseEventPayload('plan.updated', { ...plan, ...change })).toThrow();
  });

  it.each([
    [[], { done: 0, total: 0 }],
    [['pending', 'pending'], { done: 0, total: 2 }],
    [['completed', 'completed', 'in_progress', 'pending', 'pending'], { done: 2, total: 5 }],
    [['completed', 'completed'], { done: 2, total: 2 }],
  ] as const)('planProgress of %j is %j', (statuses, progress) => {
    expect(planProgress(statuses.map((status) => ({ status })))).toEqual(progress);
  });
});

describe('files.changed', () => {
  const changed = {
    turnId: 't1',
    files: [
      {
        path: 'osint/challenge.toml',
        change: 'modified',
        previousPath: null,
        added: 3,
        removed: 0,
      },
      {
        path: 'osint/README.2.md',
        change: 'renamed',
        previousPath: 'osint/README.md',
        added: 1,
        removed: 1,
      },
      { path: 'osint/photo.jpg', change: 'added', previousPath: null, added: null, removed: null },
    ],
    totalFiles: 3,
    linesAdded: 4,
    linesRemoved: 1,
  };

  it('accepts a turn diff, and one cut to its first files', () => {
    expect(parseEventPayload('files.changed', changed)).toEqual(changed);
    expect(
      parseEventPayload('files.changed', { ...changed, totalFiles: 900, linesAdded: 50 }),
    ).toBeTruthy();
  });

  it.each([
    ['a total below the listed files', { totalFiles: 2 }],
    ['added lines below the listed sum', { linesAdded: 3 }],
    ['removed lines below the listed sum', { linesRemoved: 0 }],
    ['an escaping path', { files: [{ ...changed.files[0], path: '../x' }] }],
    ['an absolute path', { files: [{ ...changed.files[0], path: '/data/workspace/x' }] }],
    ['a .git path', { files: [{ ...changed.files[0], path: '.git/index' }] }],
    ['an escaping previous path', { files: [{ ...changed.files[1], previousPath: '../x' }] }],
    ['an unknown change', { files: [{ ...changed.files[0], change: 'copied' }] }],
    [
      'too many files',
      {
        files: Array(MAX_CHANGED_FILES + 1).fill(changed.files[0]),
        totalFiles: 1000,
        linesAdded: 9999,
      },
    ],
  ])('rejects %s', (_, change) => {
    expect(() => parseEventPayload('files.changed', { ...changed, ...change })).toThrow();
  });

  it.each([
    [[], 0, 0, 0, true],
    [[{ added: 1, removed: 2 }], 1, 1, 2, true],
    [[{ added: null, removed: null }], 1, 0, 0, true],
    [[{ added: 1, removed: 0 }], 0, 1, 0, false],
    [[{ added: 5, removed: 0 }], 1, 4, 0, false],
    [[{ added: 0, removed: 5 }], 1, 0, 4, false],
  ])('consistentFilesChanged(%j, %j files, +%j −%j) is %s', (files, total, added, removed, ok) => {
    expect(
      consistentFilesChanged({
        files,
        totalFiles: total,
        linesAdded: added,
        linesRemoved: removed,
      }),
    ).toBe(ok);
  });
});

describe('background tasks', () => {
  const started = {
    taskId: 'b1',
    turnId: 't1',
    toolCallId: 'c3',
    kind: 'shell',
    title: 'Wait until every PR #95 check reaches a final state',
    command: 'gh pr checks 95 --watch',
    canStop: true,
  };

  it('validate started, updated and ended payloads', () => {
    expect(parseEventPayload('task.started', started)).toEqual(started);
    expect(parseEventPayload('task.updated', { taskId: 'b1' })).toEqual({ taskId: 'b1' });
    expect(parseEventPayload('task.updated', { taskId: 'b1', summary: null })).toEqual({
      taskId: 'b1',
      summary: null,
    });
    const ended = { taskId: 'b1', status: 'stopped', exitCode: 143, summary: null, commandId: ID };
    expect(parseEventPayload('task.ended', ended)).toEqual(ended);
    expect(() => parseEventPayload('task.started', { ...started, kind: 'daemon' })).toThrow();
    expect(() => parseEventPayload('task.started', { ...started, taskId: '' })).toThrow();
    expect(() => parseEventPayload('task.started', { ...started, canStop: undefined })).toThrow();
    expect(() => parseEventPayload('task.ended', { ...ended, status: 'killed' })).toThrow();
    expect(() => parseEventPayload('task.ended', { ...ended, commandId: 'c1' })).toThrow();
  });

  it('are stopped with session.stop_task, sent only to runners announcing tasks', () => {
    const command = { kind: 'session.stop_task', commandId: ID, sessionId: ID2, taskId: 'b1' };
    expect(parseServerMessage(JSON.stringify({ type: 'command', command }))).toEqual({
      type: 'command',
      command,
    });
    expect(() =>
      parseServerMessage(JSON.stringify({ type: 'command', command: { ...command, taskId: '' } })),
    ).toThrow();
    expect(RUNNER_CAPABILITIES).toContain('tasks');
  });

  let seq = 0;
  const ev = (body: EventBody, ts = '2026-12-10T22:00:00.000Z'): SessionEvent => ({
    ...body,
    seq: ++seq,
    ts,
  });
  const start = (taskId: string, ts?: string): SessionEvent =>
    ev({ type: 'task.started', payload: { ...started, taskId } } as EventBody, ts);
  const end = (taskId: string): SessionEvent =>
    ev({
      type: 'task.ended',
      payload: { taskId, status: 'completed', exitCode: 0, summary: null, commandId: null },
    });

  it.each([
    ['no task', () => [], []],
    ['a started task', () => [start('a')], ['a']],
    ['two tasks in start order', () => [start('b'), start('a')], ['b', 'a']],
    ['an ended task', () => [start('a'), end('a')], []],
    ['one of two ended', () => [start('a'), start('b'), end('a')], ['b']],
    ['an end without start', () => [end('x'), start('a')], ['a']],
    ['a restart of the same id', () => [start('a'), start('b'), start('a')], ['b', 'a']],
    [
      'tasks ended by the detach',
      () => [start('a'), ev({ type: 'session.detached', payload: { reason: 'stop_requested' } })],
      [],
    ],
    [
      'tasks ended by a crash',
      () => [
        start('a'),
        ev({
          type: 'session.crashed',
          payload: { reason: 'oom_killed', exitCode: 137, oomKilled: true, message: 'oom' },
        }),
      ],
      [],
    ],
    [
      'tasks ended by a stop',
      () => [start('a'), ev({ type: 'session.stopped', payload: { reason: 'user' } })],
      [],
    ],
    [
      'tasks ended by a failure',
      () => [
        start('a'),
        ev({ type: 'session.failed', payload: { reason: 'protocol_error', message: 'x' } }),
      ],
      [],
    ],
    [
      'a task started after a detach',
      () => [ev({ type: 'session.detached', payload: { reason: 'r' } }), start('a')],
      ['a'],
    ],
  ])('runningTasks with %s', (_, events, ids) => {
    expect(runningTasks(events()).map((task) => task.taskId)).toEqual(ids);
  });

  it('applies updates to running tasks only, and keeps when they started', () => {
    const events = [
      start('a', '2026-12-10T21:51:00.000Z'),
      ev({ type: 'task.updated', payload: { taskId: 'a', summary: '3 of 5 checks done' } }),
      ev({ type: 'task.updated', payload: { taskId: 'a', title: 'Watch PR #95' } }),
      ev({ type: 'task.updated', payload: { taskId: 'zzz', title: 'ignored' } }),
    ];
    expect(runningTasks(events)).toEqual([
      {
        taskId: 'a',
        kind: 'shell',
        title: 'Watch PR #95',
        command: 'gh pr checks 95 --watch',
        summary: '3 of 5 checks done',
        canStop: true,
        toolCallId: 'c3',
        seq: events[0]?.seq,
        startedAt: '2026-12-10T21:51:00.000Z',
      },
    ]);
    const cleared = [
      ...events,
      ev({ type: 'task.updated', payload: { taskId: 'a', summary: null } }),
    ];
    expect(runningTasks(cleared)[0]?.summary).toBeNull();
  });
});

describe('the new event types leave the session status alone', () => {
  const types = [
    'tool.updated',
    'plan.updated',
    'task.started',
    'task.updated',
    'task.ended',
    'files.changed',
    'usage.updated',
  ] as const;
  const statuses: SessionStatus[] = [
    'provisioning',
    'ready',
    'running',
    'waiting_permission',
    'stopping',
  ];

  it.each(types)('%s', (type) => {
    for (const status of statuses) expect(nextSessionStatus(status, type)).toBe(status);
  });
});

describe('capabilities', () => {
  it('announce each new feature by name', () => {
    expect(RUNNER_CAPABILITIES).toEqual([
      'sandbox.sleep',
      'sandbox.shared',
      'session.configure',
      'session.cancel_prompt',
      'prompt.queue_management',
      'prompt.attachments',
      'approval_modes',
      'agent_options',
      'agent.models',
      'plan.updated',
      'tool.updated',
      'tasks',
      'files.changed',
      'usage.updated',
      'workspace.rpc',
      'git.credentials',
      'git.branches',
      'pull_requests',
      'prompt.source',
      'reviews',
      'orchestrator.tools',
      'orchestrator.prompts',
      'worker.updates',
      'browser',
      'preview',
      'redaction.stream',
      'scripts',
      'environment',
      'project.mcp',
      'artifacts',
      'automation.prompts',
      'session.transfer',
      'session.handoff',
      'command.receipts',
      'agent_credential.fetch',
      'model_gateway',
      'network.denied',
      'workspace.seed',
      'session.recovery',
      'agent_host',
      'git.repositories',
    ]);
  });

  it('accept a hello announcing them', () => {
    const hello = {
      type: 'hello',
      protocolVersion: 1,
      sandboxId: ID2,
      runnerVersion: '0.0.0',
      sessions: [],
      capabilities: [...RUNNER_CAPABILITIES],
    };
    expect(parseRunnerMessage(JSON.stringify(hello))).toEqual(hello);
  });

  it('parse every new event in a stored envelope', () => {
    const event = parseSessionEvent({
      seq: 9,
      type: 'task.updated',
      payload: { taskId: 'b1', title: 'x' },
      ts: '2026-12-10T22:00:00.000Z',
    });
    expect(event.type).toBe('task.updated');
  });
});
