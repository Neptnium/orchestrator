import { describe, expect, it } from 'vitest';
import {
  CreateSessionRequestSchema,
  EventPayloadSchemas,
  isServerEventType,
  isTerminalEventType,
  nextSessionStatus,
  parseEventPayload,
  parseRunnerMessage,
  parseServerMessage,
  parseSessionEvent,
  PermissionAnswerRequestSchema,
  RepoUrlSchema,
  RunnerRepositorySnapshotSchema,
  SESSION_EVENT_TYPES,
  type SessionEventType,
  type SessionStatus,
} from './index.js';

const ID = '0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2e5f';
const ID2 = '3b4f6a1d-0000-4000-8000-000000000001';
const TS = '2026-12-10T22:00:00.000Z';
const SHA = '7fd1a60b01f91b314f59955a4e4d4e80d8edf11d';

it('validates the frozen repository list carried by session attach', () => {
  const primary = {
    id: ID,
    connectionId: ID,
    repoUrl: 'https://github.com/acme/front',
    fullName: 'acme/front',
    defaultBranch: 'main',
    defaultBranchAuto: true,
    folderName: 'front',
    primary: true,
  };
  const secondary = {
    ...primary,
    id: ID2,
    repoUrl: 'https://gitlab.com/acme/back',
    fullName: 'acme/back',
    folderName: 'back',
    primary: false,
  };
  const repositories = [primary, secondary];
  const command = parseServerMessage(
    JSON.stringify({
      type: 'command',
      command: {
        kind: 'session.attach',
        commandId: ID2,
        sessionId: ID,
        name: 'Two checkouts',
        driver: 'fake',
        repoUrl: primary.repoUrl,
        nextSeq: 2,
        repositories,
      },
    }),
  );
  expect(command).toMatchObject({ command: { repositories } });
  expect(
    RunnerRepositorySnapshotSchema.safeParse([primary, { ...secondary, id: ID }]).success,
  ).toBe(false);
  expect(
    RunnerRepositorySnapshotSchema.safeParse([primary, { ...secondary, folderName: 'FRONT' }])
      .success,
  ).toBe(false);
  expect(
    RunnerRepositorySnapshotSchema.safeParse([primary, { ...secondary, folderName: '../back' }])
      .success,
  ).toBe(false);
  expect(
    RunnerRepositorySnapshotSchema.safeParse([primary, { ...secondary, primary: true }]).success,
  ).toBe(false);
});
const SHA2 = `065ae1e${'0'.repeat(33)}`;

/** One valid example payload per event type; also used by docs/protocol.md review. */
const EXAMPLES: Record<SessionEventType, unknown> = {
  'worker.report': { id: ID, state: 'done', note: 'Checks passed' },
  'worker.activity': { state: 'waiting_input' },
  'session.created': { name: 'Fix bug', repoUrl: null, driver: 'fake', sandboxId: ID2 },
  'session.transferred': {
    commandId: ID,
    actorId: ID,
    fromUserId: ID,
    toUserId: ID2,
    fromEmail: 'owner@example.test',
    toEmail: 'teammate@example.test',
    actorEmail: 'owner@example.test',
    note: 'Please finish the tests.',
  },
  'session.handoff': {
    handoffId: ID,
    commandId: ID,
    actorId: ID,
    fromUserId: ID,
    toUserId: ID2,
    fromEmail: 'owner@example.test',
    toEmail: 'teammate@example.test',
    actorEmail: 'owner@example.test',
    action: 'requested',
    note: null,
  },
  'session.continued_from': { sessionId: ID },
  'session.continued_in': { sessionId: ID2 },
  'session.restarted': { sandboxId: ID2 },
  'session.sleeping': { commandId: ID },
  'session.resume_result': { attemptId: ID, error: 'Could not load conversation' },
  'session.ready': { workdir: '/data/workspace', driver: 'fake', runnerVersion: '0.0.0' },
  'session.configured': { commandId: ID, model: 'opus', effort: 'xhigh', approvalMode: 'auto' },
  'agent.models': {
    driver: 'claude-code',
    models: [{ id: 'opus', label: 'Opus 5.5', isDefault: true, supportedEfforts: ['low', 'high'] }],
    currentModelId: 'opus',
  },
  'workspace.cloning': { repoUrl: 'https://github.com/octocat/Hello-World.git' },
  'workspace.ready': { path: '/data/workspace', repoUrl: null, commit: null },
  'user.message': { commandId: ID, text: 'hello' },
  'prompt.cancelled': { commandId: ID, reason: 'user' },
  'prompt.edited': {
    commandId: ID,
    promptCommandId: ID,
    actorId: ID,
    text: 'edited',
    attachments: [],
  },
  'prompts.reordered': { commandId: ID, actorId: ID, promptCommandIds: [ID] },
  'turn.started': { turnId: 't1', commandId: ID },
  'assistant.delta': { turnId: 't1', messageId: 'm1', text: 'Hel' },
  'reasoning.delta': { turnId: 't1', messageId: 'r1', text: 'Thinking' },
  'tool.call': {
    turnId: 't1',
    toolCallId: 'c1',
    name: 'read_file',
    title: 'Read README.md',
    kind: 'read',
    input: { path: 'README.md' },
  },
  'tool.result': { turnId: 't1', toolCallId: 'c1', status: 'completed', output: '# Title' },
  'tool.updated': { turnId: 't1', toolCallId: 'c1', title: 'Write r5.md' },
  'plan.updated': {
    turnId: 't1',
    planId: 'plan',
    entries: [{ content: 'Scaffold', status: 'in_progress', priority: null }],
    explanation: null,
  },
  'task.started': {
    taskId: 'b1',
    turnId: 't1',
    toolCallId: 'c3',
    kind: 'shell',
    title: 'Watch the checks',
    command: 'gh pr checks 95 --watch',
    canStop: true,
  },
  'task.updated': { taskId: 'b1', summary: '3 of 5 checks done' },
  'task.ended': { taskId: 'b1', status: 'stopped', exitCode: null, summary: null, commandId: ID },
  'files.changed': {
    turnId: 't1',
    files: [
      { path: 'a/challenge.toml', change: 'modified', previousPath: null, added: 3, removed: 0 },
    ],
    totalFiles: 1,
    linesAdded: 3,
    linesRemoved: 0,
  },
  'usage.updated': {
    driver: 'claude-code',
    accountLabel: 'you@example.com',
    planLabel: 'Claude Max',
    meters: [
      {
        meterId: 'seven_day',
        label: 'Weekly limit',
        model: null,
        windowSeconds: 604800,
        usedPercent: 8,
        resetsAt: TS,
        status: 'ok',
      },
    ],
  },
  'branch.created': { branch: 'orch/elf-run/root', baseBranch: 'main', baseCommit: SHA },
  'branch.pushed': {
    branch: 'orch/elf-run/root',
    headCommit: SHA2,
    previousCommit: SHA,
    forced: false,
    commitCount: 1,
    commits: [{ sha: SHA2, subject: 'feat: add the health check', authoredAt: TS, replaces: null }],
  },
  'pull_request.requested': {
    requestId: 'pr-1',
    turnId: 't1',
    toolCallId: 'c4',
    title: 'Add a health check',
    body: 'Adds `GET /health`.',
    draft: false,
  },
  'pull_request.linked': {
    commandId: ID,
    requestId: 'pr-1',
    origin: 'agent',
    number: 95,
    title: 'Add a health check',
    draft: false,
    headRef: 'orch/elf-run/root',
    baseRef: 'main',
  },
  'pull_request.failed': {
    commandId: ID,
    requestId: 'pr-1',
    code: 'no_branch',
    message: 'The branch is not on the git host yet.',
  },
  'review.submitted': {
    reviewId: ID,
    turnId: 't1',
    verdict: 'changes_requested',
    summary: 'One thing to fix.',
    comments: [
      { path: 'src/health.ts', line: 14, body: 'Handle the timeout.', severity: 'blocking' },
    ],
  },
  'worker.spawned': {
    requestId: ID,
    turnId: 't1',
    toolCallId: 'c4',
    workerSessionId: ID2,
    title: 'OSINT multi : radar et plaque floutée (speed-trap)',
    driver: 'claude-code',
    model: 'opus',
    effort: 'xhigh',
    approvalMode: 'auto',
    branch: 'orch/speed-trap/root',
  },
  'browser.opened': { viewport: { width: 1280, height: 800 } },
  'browser.navigated': {
    url: 'http://localhost:8080/challenges/speed-trap',
    title: 'cctf-2 · Challenges',
    canGoBack: false,
    canGoForward: false,
    source: 'agent',
  },
  'browser.agent_browsing': { active: true, turnId: 't1' },
  'browser.closed': { reason: 'idle' },
  'network.denied': { host: 'registry.example.com', port: 443 },
  'script.started': {
    runId: 'r-1',
    origin: { kind: 'setup', stepIndex: 0, stepCount: 2 },
    title: 'Step 1',
    command: 'pnpm install --frozen-lockfile',
    timeLimitMinutes: 30,
  },
  'script.finished': {
    runId: 'r-1',
    outcome: 'succeeded',
    exitCode: 0,
    durationMs: 8123,
    output: 'Done in 8.1s',
    truncated: false,
    blobKey: null,
  },
  'artifact.created': {
    artifact: {
      id: ID,
      name: 'solve.py',
      mediaType: 'text/x-python',
      size: 812,
      sha256: 'b'.repeat(64),
    },
    turnId: 't-1',
    toolCallId: null,
  },
  'permission.requested': {
    turnId: 't1',
    requestId: 'p1',
    toolCallId: 'c2',
    title: 'Run npm test',
    description: null,
    options: [
      { optionId: 'allow', label: 'Allow', kind: 'allow_once' },
      { optionId: 'deny', label: 'Deny', kind: 'reject_once' },
    ],
  },
  'permission.resolved': {
    turnId: 't1',
    requestId: 'p1',
    decision: 'allow',
    optionId: 'allow',
    source: 'user',
  },
  'turn.completed': { turnId: 't1', stopReason: 'end_turn' },
  'agent.error': { turnId: null, message: 'boom', fatal: false },
  'action.refused': { turnId: 't1', toolCallId: 'call-1', reason: 'Deletes the whole disk' },
  'session.detached': { reason: 'stop_requested' },
  'session.history_incomplete': { reason: 'crash', lastStoredSeq: 12, message: 'lost' },
  'session.recovering': { lastStoredSeq: 12, message: 'recovering' },
  'session.stopped': { reason: 'user' },
  'session.crashed': {
    reason: 'oom_killed',
    exitCode: 137,
    oomKilled: true,
    message: 'Out of memory',
  },
  'session.failed': { reason: 'provision_failed', message: 'image not found' },
};

describe('session events', () => {
  it('has a valid example for every type', () => {
    for (const type of SESSION_EVENT_TYPES) {
      const event = parseSessionEvent({ seq: 1, type, payload: EXAMPLES[type], ts: TS });
      expect(event.type).toBe(type);
    }
    expect(Object.keys(EXAMPLES).sort()).toEqual([...SESSION_EVENT_TYPES].sort());
  });

  it('applies payload defaults', () => {
    const payload = parseEventPayload('tool.result', EXAMPLES['tool.result']);
    expect(payload.truncated).toBe(false);
    expect(payload.blobKey).toBeNull();
    expect(parseEventPayload('turn.completed', EXAMPLES['turn.completed']).usage).toBeNull();
  });

  it('rejects unknown types, bad seq and payload mismatches', () => {
    expect(() => parseSessionEvent({ seq: 1, type: 'nope', payload: {}, ts: TS })).toThrow();
    expect(() =>
      parseSessionEvent({ seq: 0, type: 'turn.started', payload: { turnId: 't' }, ts: TS }),
    ).toThrow();
    expect(() =>
      parseSessionEvent({ seq: 1, type: 'turn.started', payload: { turn: 't' }, ts: TS }),
    ).toThrow();
    expect(() =>
      parseSessionEvent({ seq: 1, type: 'turn.started', payload: { turnId: 't' }, ts: 'now' }),
    ).toThrow();
  });

  it('classifies server and terminal types', () => {
    expect(isServerEventType('session.created')).toBe(true);
    expect(isServerEventType('assistant.delta')).toBe(false);
    expect(isTerminalEventType('session.crashed')).toBe(true);
    expect(isTerminalEventType('session.detached')).toBe(false);
    expect(Object.keys(EventPayloadSchemas)).toHaveLength(SESSION_EVENT_TYPES.length);
  });
});

describe('session status projection', () => {
  const run = (types: SessionEventType[], from: SessionStatus = 'provisioning') =>
    types.reduce<SessionStatus>((status, type) => nextSessionStatus(status, type), from);

  it('follows a normal turn with a permission request', () => {
    expect(run(['session.created', 'session.ready', 'user.message', 'turn.started'])).toBe(
      'running',
    );
    expect(run(['session.ready', 'turn.started', 'permission.requested'])).toBe(
      'waiting_permission',
    );
    expect(
      run(['session.ready', 'turn.started', 'permission.requested', 'permission.resolved']),
    ).toBe('running');
    expect(run(['session.ready', 'turn.started', 'turn.completed'])).toBe('ready');
  });

  it('never leaves a terminal status', () => {
    expect(run(['session.crashed', 'session.ready', 'turn.started'])).toBe('crashed');
    expect(run(['session.stopped', 'session.crashed'])).toBe('stopped');
  });

  it('keeps stopping until a terminal event', () => {
    expect(run(['turn.started', 'turn.completed', 'session.detached'], 'stopping')).toBe(
      'stopping',
    );
    expect(run(['session.stopped'], 'stopping')).toBe('stopped');
  });
});

describe('runner messages', () => {
  it('round-trips hello, events and acks', () => {
    const hello = parseRunnerMessage(
      JSON.stringify({
        type: 'hello',
        protocolVersion: 1,
        sandboxId: ID2,
        runnerVersion: '0.0.0',
        sessions: [{ sessionId: ID, lastSeq: 3 }],
      }),
    );
    expect(hello.type).toBe('hello');
    const events = parseRunnerMessage(
      JSON.stringify({
        type: 'events',
        sessionId: ID,
        events: [{ seq: 2, type: 'turn.started', payload: { turnId: 't' }, ts: TS }],
      }),
    );
    expect(events.type === 'events' && events.events[0]?.seq).toBe(2);
    expect(parseRunnerMessage(JSON.stringify({ type: 'command.ack', commandId: ID })).type).toBe(
      'command.ack',
    );
  });

  it('carries capabilities in hello, as plain strings', () => {
    const hello = parseRunnerMessage(
      JSON.stringify({
        type: 'hello',
        protocolVersion: 1,
        sandboxId: ID2,
        runnerVersion: '0.0.0',
        sessions: [],
        capabilities: ['session.configure', 'some.future.feature'],
      }),
    );
    expect(hello.type === 'hello' && hello.capabilities).toEqual([
      'session.configure',
      'some.future.feature',
    ]);
  });

  it('rejects malformed frames', () => {
    expect(() => parseRunnerMessage('not json')).toThrow(SyntaxError);
    expect(() =>
      parseRunnerMessage(JSON.stringify({ type: 'events', sessionId: ID, events: [] })),
    ).toThrow();
  });

  it('parses every server message kind', () => {
    const frames = [
      { type: 'welcome', protocolVersion: 1, sandboxId: ID2, acked: [], closed: [] },
      { type: 'ack', sessionId: ID, upToSeq: 5 },
      {
        type: 'command',
        command: {
          kind: 'session.attach',
          commandId: ID2,
          sessionId: ID,
          name: 'x',
          driver: 'fake',
          repoUrl: null,
          nextSeq: 2,
        },
      },
      {
        type: 'command',
        command: { kind: 'session.prompt', commandId: ID2, sessionId: ID, text: 'hi' },
      },
      {
        type: 'command',
        command: {
          kind: 'session.permission',
          commandId: ID2,
          sessionId: ID,
          requestId: 'p1',
          decision: 'deny',
          optionId: null,
        },
      },
      { type: 'command', command: { kind: 'session.cancel', commandId: ID2, sessionId: ID } },
      {
        type: 'command',
        command: {
          kind: 'session.cancel_prompt',
          commandId: ID2,
          sessionId: ID,
          promptCommandId: ID,
        },
      },
      {
        type: 'command',
        command: { kind: 'session.configure', commandId: ID2, sessionId: ID, effort: null },
      },
      {
        type: 'command',
        command: { kind: 'session.detach', commandId: ID2, sessionId: ID, reason: 'stop' },
      },
      { type: 'session.closed', sessionId: ID, reason: 'stopped' },
      { type: 'error', code: 'unauthorized', message: 'bad token' },
    ];
    for (const frame of frames) {
      expect(parseServerMessage(JSON.stringify(frame)).type).toBe(frame.type);
    }
  });
});

describe('REST DTOs', () => {
  it('validates repository URLs', () => {
    expect(RepoUrlSchema.safeParse('https://github.com/octocat/Hello-World.git').success).toBe(
      true,
    );
    expect(RepoUrlSchema.safeParse('http://github.com/a/b').success).toBe(false);
    expect(RepoUrlSchema.safeParse('git@github.com:a/b.git').success).toBe(false);
    expect(RepoUrlSchema.safeParse('file:///etc/passwd').success).toBe(false);
    expect(RepoUrlSchema.safeParse('https://user:pass@github.com/a/b').success).toBe(false);
  });

  it('applies session creation defaults', () => {
    expect(CreateSessionRequestSchema.parse({ name: '  demo ' })).toEqual({
      name: 'demo',
      repoUrl: null,
      driver: 'fake',
      projectId: null,
      role: 'worker',
      title: null,
      parentSessionId: null,
      model: null,
      effort: null,
      approvalMode: 'approve_for_me',
    });
    expect(CreateSessionRequestSchema.safeParse({ name: '' }).success).toBe(false);
    expect(CreateSessionRequestSchema.safeParse({ name: 'x', driver: 'other' }).success).toBe(
      false,
    );
    expect(PermissionAnswerRequestSchema.parse({ decision: 'allow' }).optionId).toBeNull();
  });
});
