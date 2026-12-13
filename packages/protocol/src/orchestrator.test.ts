import { describe, expect, it } from 'vitest';
import {
  APPROVAL_MODES,
  type ApprovalMode,
  approvalModeRank,
  BOARD_STATE_INFO,
  capWorkerApprovalMode,
  decideApproval,
  decideOrchestratorTool,
  decideOrchestratorToolApproval,
  decideWorkerPromptSupport,
  DEFAULT_APPROVAL_MODE,
  DEFAULT_ORCHESTRATOR_OUTPUT_CHARS,
  DEFAULT_ORCHESTRATOR_SUGGESTIONS,
  EnsureOrchestratorRequestSchema,
  type EventBody,
  FRAME_BUDGET_BYTES,
  MAX_ORCHESTRATOR_ERROR_MESSAGE_LENGTH,
  MAX_ORCHESTRATOR_LIVE_WORKERS,
  MAX_ORCHESTRATOR_MESSAGE_LENGTH,
  MAX_ORCHESTRATOR_OUTPUT_CHARS,
  MAX_ORCHESTRATOR_OUTPUT_ENTRIES,
  MAX_ORCHESTRATOR_OUTPUT_ENTRY_CHARS,
  MAX_ORCHESTRATOR_OUTPUT_EVENTS,
  MAX_ORCHESTRATOR_REQUESTS_IN_FLIGHT,
  MAX_ORCHESTRATOR_SUGGESTION_LABEL_LENGTH,
  MAX_ORCHESTRATOR_SUGGESTIONS,
  MAX_ORCHESTRATOR_WORKERS_LISTED,
  MAX_PROMPT_LENGTH,
  MAX_SESSION_NAME_LENGTH,
  MAX_SESSION_TITLE_LENGTH,
  isMutatingOrchestratorTool,
  ORCHESTRATOR_ERROR_CODES,
  ORCHESTRATOR_MUTATING_TOOL_OPS,
  ORCHESTRATOR_OUTPUT_KINDS,
  ORCHESTRATOR_REQUEST_REPLAY_MS,
  ORCHESTRATOR_REQUEST_TIMEOUT_MS,
  ORCHESTRATOR_TOOL_MIN_APPROVAL_MODE,
  ORCHESTRATOR_TOOL_OPS,
  type OrchestratorCallerInput,
  OrchestratorErrorCodeSchema,
  OrchestratorErrorSchema,
  OrchestratorHomeSchema,
  OrchestratorMessageTextSchema,
  OrchestratorOutputEntrySchema,
  OrchestratorOutputKindSchema,
  OrchestratorRequestMessageSchema,
  OrchestratorResponseMessageSchema,
  OrchestratorSuggestionSchema,
  type OrchestratorTargetInput,
  type OrchestratorToolOp,
  OrchestratorToolRequestSchema,
  OrchestratorToolResponseSchema,
  OrchestratorToolResultSchema,
  type OrchestratorWorker,
  OrchestratorWorkerSchema,
  parseEventPayload,
  parseRunnerMessage,
  parseServerMessage,
  recentWorkerOutput,
  REDACTED,
  RUNNER_CAPABILITIES,
  SecretRedactor,
  SecretStream,
  SESSION_ROLE_LABELS,
  SESSION_ROLES,
  type SessionEvent,
  WORKER_WAITING_REASONS,
  type WorkerOutputOptions,
  type WorkerOutputView,
  WorkerWaitingReasonSchema,
  type SessionStatus,
  type SessionSummary,
  SessionSummarySchema,
  spawnedWorkerStatus,
  spawnGroups,
  toOrchestratorWorker,
} from './index.js';

const ORCHESTRATOR = '0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2e70';
const WORKER = '0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2e71';
const OTHER_WORKER = '0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2e72';
const PROJECT = '7c1d6a1d-0000-4000-8000-000000000001';
const REQUEST = '5d1e6a1d-0000-4000-8000-0000000000a1';
const COMMAND = '0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2f12';
const TS = '2026-12-12T09:01:07.000Z';
const TITLE = 'OSINT multi : radar et plaque floutée (speed-trap)';

describe('worker prompt capability', () => {
  it.each([
    { capabilities: undefined },
    { capabilities: [] },
    { capabilities: ['prompt.source'] },
    { capabilities: ['orchestrator.tools'] },
  ])(
    'refuses a first prompt before provisioning with capabilities $capabilities',
    ({ capabilities }) => {
      const decision = decideWorkerPromptSupport(capabilities);
      expect(decision).toEqual({ allowed: false, code: 'unsupported' });
      expect(
        OrchestratorToolResultSchema.parse({
          status: 'error',
          error: { code: 'unsupported', message: 'The worker runner lacks orchestrator.prompts.' },
        }),
      ).toMatchObject({ status: 'error', error: { code: 'unsupported' } });
    },
  );

  it('allows the first prompt only for a runner with orchestrator.prompts', () => {
    expect(decideWorkerPromptSupport(['prompt.source', 'orchestrator.prompts'])).toEqual({
      allowed: true,
    });
  });
});

/**
 * Builds a session as a server of this version returns it.
 *
 * @param change - Fields to set.
 * @returns The session, with every default applied.
 */
function session(change: Record<string, unknown> = {}): SessionSummary {
  return SessionSummarySchema.parse({
    id: WORKER,
    name: 'speed-trap',
    status: 'running',
    driver: 'claude-code',
    repoUrl: 'https://github.com/example/cctf-2.git',
    sandboxId: null,
    lastSeq: 9,
    createdAt: TS,
    updatedAt: TS,
    projectId: PROJECT,
    role: 'worker',
    title: TITLE,
    branch: 'orch/speed-trap/root',
    parentSessionId: ORCHESTRATOR,
    model: 'opus',
    effort: 'xhigh',
    approvalMode: 'auto',
    activity: 'working',
    lastActivityAt: TS,
    ...change,
  });
}

const worker: OrchestratorWorker = toOrchestratorWorker(session(), ORCHESTRATOR);

/**
 * Numbers event bodies into a log.
 *
 * @param bodies - Event bodies, in order.
 * @returns The events, with seq from 1.
 */
function numbered(bodies: EventBody[]): SessionEvent[] {
  return bodies.map((body, index) => ({ ...body, seq: index + 1, ts: TS }));
}

describe('orchestrator enums', () => {
  it.each([
    ['error codes', OrchestratorErrorCodeSchema, ORCHESTRATOR_ERROR_CODES],
    ['output kinds', OrchestratorOutputKindSchema, ORCHESTRATOR_OUTPUT_KINDS],
    ['reasons a worker waits', WorkerWaitingReasonSchema, WORKER_WAITING_REASONS],
  ] as const)('accept the %s, and nothing else', (_name, schema, values) => {
    for (const value of values) expect(schema.parse(value)).toBe(value);
    for (const other of ['nope', '', null, 1, values[0].toUpperCase()]) {
      expect(schema.safeParse(other).success).toBe(false);
    }
  });
});

describe('capabilities and roles', () => {
  it('announce the tools and the prompt sources separately', () => {
    expect(RUNNER_CAPABILITIES).toContain('orchestrator.tools');
    expect(RUNNER_CAPABILITIES).toContain('orchestrator.prompts');
  });

  it('announce the redaction of text as a stream, which exporting a worker text needs', () => {
    expect(RUNNER_CAPABILITIES).toContain('redaction.stream');
  });

  it('label every role', () => {
    expect(Object.keys(SESSION_ROLE_LABELS).sort()).toEqual([...SESSION_ROLES].sort());
    expect(SESSION_ROLE_LABELS).toEqual({
      worker: 'Worker',
      orchestrator: 'Orchestrator',
      reviewer: 'Reviewer',
    });
  });

  it('tell a runner the role of a session it attaches, when the server says it', () => {
    const attach = {
      kind: 'session.attach',
      commandId: COMMAND,
      sessionId: ORCHESTRATOR,
      name: 'orchestrator',
      driver: 'claude-code',
      repoUrl: null,
      nextSeq: 2,
    };
    const parse = (command: unknown): unknown =>
      parseServerMessage(JSON.stringify({ type: 'command', command }));
    for (const role of SESSION_ROLES) {
      expect(parse({ ...attach, role })).toEqual({ type: 'command', command: { ...attach, role } });
    }
    // Absent stays absent: a stored command is compared as it is.
    expect(parse(attach)).toEqual({ type: 'command', command: attach });
    expect(() => parse({ ...attach, role: 'admin' })).toThrow();
    expect(() => parse({ ...attach, role: null })).toThrow();
  });
});

describe('the tools', () => {
  it('are five, by name', () => {
    expect(ORCHESTRATOR_TOOL_OPS).toEqual([
      'list_workers',
      'create_worker',
      'message_worker',
      'stop_worker',
      'read_worker_output',
    ]);
  });

  it('have the limits of a prompt, a bounded listing and a bounded output', () => {
    expect(MAX_ORCHESTRATOR_MESSAGE_LENGTH).toBe(MAX_PROMPT_LENGTH);
    expect(MAX_ORCHESTRATOR_LIVE_WORKERS).toBe(16);
    expect(MAX_ORCHESTRATOR_WORKERS_LISTED).toBe(200);
    expect(MAX_ORCHESTRATOR_OUTPUT_CHARS).toBe(50_000);
    expect(DEFAULT_ORCHESTRATOR_OUTPUT_CHARS).toBeLessThanOrEqual(MAX_ORCHESTRATOR_OUTPUT_CHARS);
    expect(MAX_ORCHESTRATOR_OUTPUT_ENTRY_CHARS).toBeLessThanOrEqual(MAX_ORCHESTRATOR_OUTPUT_CHARS);
    expect(MAX_ORCHESTRATOR_OUTPUT_ENTRIES).toBe(200);
    expect(MAX_ORCHESTRATOR_OUTPUT_EVENTS).toBe(2000);
    expect(MAX_ORCHESTRATOR_REQUESTS_IN_FLIGHT).toBe(8);
    expect(ORCHESTRATOR_REQUEST_TIMEOUT_MS).toBe(30_000);
    // A runner that timed out can still repeat its request and get the first answer.
    expect(ORCHESTRATOR_REQUEST_REPLAY_MS).toBeGreaterThan(10 * ORCHESTRATOR_REQUEST_TIMEOUT_MS);
  });
});

describe('a worker as the tools see it', () => {
  it('is a session without its sandbox, repository or owner', () => {
    expect(worker).toEqual({
      sessionId: WORKER,
      name: 'speed-trap',
      title: TITLE,
      driver: 'claude-code',
      model: 'opus',
      effort: 'xhigh',
      approvalMode: 'auto',
      status: 'running',
      activity: 'working',
      branch: 'orch/speed-trap/root',
      pullRequest: null,
      spawnedByCaller: true,
      archived: false,
      createdAt: TS,
      lastActivityAt: TS,
    });
    expect(OrchestratorWorkerSchema.parse(worker)).toEqual(worker);
    for (const hidden of ['repoUrl', 'sandboxId', 'projectId', 'parentSessionId', 'automation']) {
      expect(worker).not.toHaveProperty(hidden);
    }
  });

  it('shows the name when the session has no title', () => {
    expect(toOrchestratorWorker(session({ title: null }), ORCHESTRATOR).title).toBe('speed-trap');
  });

  it('says whether the asking orchestrator created it, and whether it is archived', () => {
    expect(toOrchestratorWorker(session(), OTHER_WORKER).spawnedByCaller).toBe(false);
    expect(toOrchestratorWorker(session({ parentSessionId: null }), ORCHESTRATOR)).toMatchObject({
      spawnedByCaller: false,
    });
    expect(toOrchestratorWorker(session({ archivedAt: TS }), ORCHESTRATOR).archived).toBe(true);
  });

  it('carries the pull request with its states', () => {
    const pullRequest = {
      number: 96,
      url: 'https://github.com/example/cctf-2/pull/96',
      state: 'open',
      checks: 'passing',
      review: 'required',
      mergeable: 'mergeable',
      autoFixInProgress: false,
    };
    const withPr = toOrchestratorWorker(session({ pullRequest }), ORCHESTRATOR);
    expect(withPr.pullRequest).toEqual(pullRequest);
    expect(OrchestratorWorkerSchema.parse(withPr)).toEqual(withPr);
  });

  it.each([
    ['no session id', { sessionId: undefined }],
    ['a session id that is not a UUID', { sessionId: 'cctf-2-7' }],
    ['an unknown status', { status: 'paused' }],
    ['an unknown activity', { activity: 'waiting' }],
    ['an unknown approval mode', { approvalMode: 'yolo' }],
    ['a missing pull request field', { pullRequest: undefined }],
    ['a missing archive flag', { archived: undefined }],
    ['a pull request without number', { pullRequest: { url: 'https://example.com/pull/1' } }],
  ])('rejects %s', (_name, change) => {
    expect(OrchestratorWorkerSchema.safeParse({ ...worker, ...change }).success).toBe(false);
  });
});

const createWorker = {
  op: 'create_worker',
  title: TITLE,
  name: 'speed-trap',
  prompt: 'Crée le challenge Speed Trap.',
  driver: 'codex',
  model: 'gpt-6.2-sol',
  effort: 'high',
  approvalMode: 'approve_for_me',
};

describe('tool requests', () => {
  it('parse every tool unchanged', () => {
    for (const request of [
      { op: 'list_workers', includeArchived: false },
      createWorker,
      { ...createWorker, name: null, driver: null, model: null, effort: null, approvalMode: null },
      { op: 'message_worker', workerSessionId: WORKER, text: 'Limite à 3 essais.' },
      { op: 'stop_worker', workerSessionId: WORKER },
      { op: 'read_worker_output', workerSessionId: WORKER, maxChars: 12_000 },
    ]) {
      expect(OrchestratorToolRequestSchema.parse(request)).toEqual(request);
    }
  });

  it('trim the texts an agent wrote', () => {
    expect(
      OrchestratorToolRequestSchema.parse({
        ...createWorker,
        title: '  Speed Trap  ',
        name: ' speed-trap ',
        prompt: '\n  Crée le challenge.  \n',
      }),
    ).toMatchObject({ title: 'Speed Trap', name: 'speed-trap', prompt: 'Crée le challenge.' });
    expect(OrchestratorMessageTextSchema.parse('  go  ')).toBe('go');
  });

  it('accept a prompt as long as the user may write, and no longer', () => {
    const longest = 'a'.repeat(MAX_ORCHESTRATOR_MESSAGE_LENGTH);
    expect(OrchestratorMessageTextSchema.parse(longest)).toHaveLength(20_000);
    expect(OrchestratorMessageTextSchema.safeParse(`${longest}a`).success).toBe(false);
    expect(
      OrchestratorToolRequestSchema.safeParse({ ...createWorker, prompt: `${longest}a` }).success,
    ).toBe(false);
    expect(
      OrchestratorToolRequestSchema.safeParse({
        op: 'message_worker',
        workerSessionId: WORKER,
        text: `${longest}a`,
      }).success,
    ).toBe(false);
  });

  it('cannot name a project, an owner or a role: such fields are dropped', () => {
    const parsed = OrchestratorToolRequestSchema.parse({
      ...createWorker,
      projectId: PROJECT,
      ownerId: 'someone-else',
      role: 'orchestrator',
      parentSessionId: OTHER_WORKER,
      repoUrl: 'https://github.com/other/repo.git',
      branch: 'main',
    });
    expect(parsed).toEqual(createWorker);
    const listed = OrchestratorToolRequestSchema.parse({
      op: 'list_workers',
      includeArchived: true,
      projectId: OTHER_WORKER,
    });
    expect(listed).toEqual({ op: 'list_workers', includeArchived: true });
  });

  it.each([
    ['an unknown tool', { op: 'delete_worker', workerSessionId: WORKER }],
    ['a tool that changes project settings', { op: 'update_project', name: 'x' }],
    ['a tool that answers a permission request', { op: 'answer_permission', decision: 'allow' }],
    ['a listing that does not say whether archived workers count', { op: 'list_workers' }],
    ['a worker without title', { ...createWorker, title: '   ' }],
    [
      'a worker with a title past the limit',
      { ...createWorker, title: 't'.repeat(MAX_SESSION_TITLE_LENGTH + 1) },
    ],
    ['a worker with an empty name', { ...createWorker, name: ' ' }],
    [
      'a worker with a name past the limit',
      { ...createWorker, name: 'n'.repeat(MAX_SESSION_NAME_LENGTH + 1) },
    ],
    ['a worker without prompt', { ...createWorker, prompt: '' }],
    ['a worker with a blank prompt', { ...createWorker, prompt: ' \n ' }],
    ['a worker with an unknown driver', { ...createWorker, driver: 'gemini' }],
    ['a worker with an unknown effort', { ...createWorker, effort: 'max' }],
    ['a worker with an unknown approval mode', { ...createWorker, approvalMode: 'bypass' }],
    ['a worker that leaves the driver out', { ...createWorker, driver: undefined }],
    ['a message without text', { op: 'message_worker', workerSessionId: WORKER }],
    ['a message to nobody', { op: 'message_worker', text: 'go' }],
    [
      'a message to something that is not a session',
      { op: 'message_worker', workerSessionId: 'cctf-2-7', text: 'go' },
    ],
    ['a stop without worker', { op: 'stop_worker' }],
    [
      'a read of zero characters',
      { op: 'read_worker_output', workerSessionId: WORKER, maxChars: 0 },
    ],
    [
      'a read past the limit',
      {
        op: 'read_worker_output',
        workerSessionId: WORKER,
        maxChars: MAX_ORCHESTRATOR_OUTPUT_CHARS + 1,
      },
    ],
    ['a read without size', { op: 'read_worker_output', workerSessionId: WORKER }],
  ])('reject %s', (_name, request) => {
    expect(OrchestratorToolRequestSchema.safeParse(request).success).toBe(false);
  });
});

const entry = {
  seq: 7,
  ts: TS,
  kind: 'assistant',
  text: 'Je lance la plateforme.',
  truncated: false,
};

describe('tool responses', () => {
  it('parse every tool unchanged', () => {
    for (const response of [
      { op: 'list_workers', workers: [worker], truncated: false },
      { op: 'list_workers', workers: [], truncated: false },
      { op: 'create_worker', worker },
      { op: 'message_worker', worker, commandId: COMMAND },
      { op: 'stop_worker', worker: { ...worker, status: 'stopping', activity: 'stopping' } },
      { op: 'read_worker_output', worker, entries: [entry], truncated: true, textOmitted: false },
      { op: 'read_worker_output', worker, entries: [], truncated: false, textOmitted: true },
    ]) {
      expect(OrchestratorToolResponseSchema.parse(response)).toEqual(response);
    }
  });

  it.each([
    [
      'a listing past the limit',
      {
        op: 'list_workers',
        workers: Array.from({ length: MAX_ORCHESTRATOR_WORKERS_LISTED + 1 }, () => worker),
        truncated: true,
      },
    ],
    ['a listing that does not say whether it is complete', { op: 'list_workers', workers: [] }],
    ['a creation without worker', { op: 'create_worker' }],
    ['a message without the command it queued', { op: 'message_worker', worker }],
    [
      'an output past its number of entries',
      {
        op: 'read_worker_output',
        worker,
        entries: Array.from({ length: MAX_ORCHESTRATOR_OUTPUT_ENTRIES + 1 }, () => entry),
        truncated: true,
      },
    ],
    [
      'an output entry past its length',
      {
        op: 'read_worker_output',
        worker,
        entries: [{ ...entry, text: 'x'.repeat(MAX_ORCHESTRATOR_OUTPUT_ENTRY_CHARS + 1) }],
        truncated: false,
      },
    ],
    [
      'an output entry of an unknown kind',
      {
        op: 'read_worker_output',
        worker,
        entries: [{ ...entry, kind: 'reasoning' }],
        truncated: false,
      },
    ],
    ['an unknown tool', { op: 'delete_worker', worker }],
  ])('reject %s', (_name, response) => {
    expect(OrchestratorToolResponseSchema.safeParse(response).success).toBe(false);
  });

  it('name seven kinds of output entry', () => {
    expect(ORCHESTRATOR_OUTPUT_KINDS).toEqual([
      'user_prompt',
      'orchestrator_prompt',
      'automatic_prompt',
      'assistant',
      'tool',
      'permission',
      'error',
    ]);
    expect(OrchestratorOutputEntrySchema.parse(entry)).toEqual(entry);
    expect(OrchestratorOutputEntrySchema.safeParse({ ...entry, seq: 0 }).success).toBe(false);
    expect(
      OrchestratorOutputEntrySchema.safeParse({ ...entry, truncated: undefined }).success,
    ).toBe(false);
  });

  it('stay within a frame at their largest, whatever the characters', () => {
    // A control character takes six bytes once escaped in JSON.
    const text = '\u0001'.repeat(MAX_ORCHESTRATOR_OUTPUT_ENTRY_CHARS);
    const count = Math.ceil(MAX_ORCHESTRATOR_OUTPUT_CHARS / MAX_ORCHESTRATOR_OUTPUT_ENTRY_CHARS);
    const output = {
      type: 'orchestrator.response',
      requestId: REQUEST,
      sessionId: ORCHESTRATOR,
      result: {
        status: 'ok',
        response: {
          op: 'read_worker_output',
          worker,
          entries: Array.from({ length: count }, () => ({ ...entry, text })),
          truncated: true,
          textOmitted: false,
        },
      },
    };
    expect(parseServerMessage(JSON.stringify(output)).type).toBe('orchestrator.response');
    expect(new TextEncoder().encode(JSON.stringify(output)).length).toBeLessThan(
      FRAME_BUDGET_BYTES,
    );
    const listing = {
      ...output,
      result: {
        status: 'ok',
        response: {
          op: 'list_workers',
          workers: Array.from({ length: MAX_ORCHESTRATOR_WORKERS_LISTED }, () => ({
            ...worker,
            title: 'é'.repeat(MAX_SESSION_TITLE_LENGTH),
          })),
          truncated: true,
        },
      },
    };
    expect(new TextEncoder().encode(JSON.stringify(listing)).length).toBeLessThan(
      FRAME_BUDGET_BYTES,
    );
  });
});

describe('tool errors', () => {
  it('name what the server answers and what the runner reports itself', () => {
    expect(ORCHESTRATOR_ERROR_CODES).toEqual([
      'forbidden',
      'not_found',
      'session_closed',
      'worker_closed',
      'limit_reached',
      'driver_unavailable',
      'unsupported',
      'invalid_request',
      'busy',
      'internal',
      'server_unavailable',
      'timeout',
    ]);
  });

  it('carry a code and a bounded message', () => {
    const error = { code: 'limit_reached', message: 'Already 16 workers alive.' };
    expect(OrchestratorErrorSchema.parse(error)).toEqual(error);
    expect(OrchestratorErrorSchema.safeParse({ code: 'unauthorized', message: 'm' }).success).toBe(
      false,
    );
    expect(OrchestratorErrorSchema.safeParse({ code: 'internal' }).success).toBe(false);
    expect(
      OrchestratorErrorSchema.safeParse({
        code: 'internal',
        message: 'm'.repeat(MAX_ORCHESTRATOR_ERROR_MESSAGE_LENGTH + 1),
      }).success,
    ).toBe(false);
  });

  it('are one of the two results of a request', () => {
    const ok = { status: 'ok', response: { op: 'create_worker', worker } };
    expect(OrchestratorToolResultSchema.parse(ok)).toEqual(ok);
    const failed = { status: 'error', error: { code: 'not_found', message: 'No such worker.' } };
    expect(OrchestratorToolResultSchema.parse(failed)).toEqual(failed);
    expect(OrchestratorToolResultSchema.safeParse({ status: 'ok' }).success).toBe(false);
    expect(OrchestratorToolResultSchema.safeParse({ status: 'error' }).success).toBe(false);
    expect(OrchestratorToolResultSchema.safeParse({ status: 'pending' }).success).toBe(false);
  });
});

describe('orchestrator messages on the runner socket', () => {
  const request = {
    type: 'orchestrator.request',
    requestId: REQUEST,
    sessionId: ORCHESTRATOR,
    request: { op: 'stop_worker', workerSessionId: WORKER },
  };
  const response = {
    type: 'orchestrator.response',
    requestId: REQUEST,
    sessionId: ORCHESTRATOR,
    result: { status: 'ok', response: { op: 'stop_worker', worker } },
  };

  it('have a schema per direction', () => {
    expect(OrchestratorRequestMessageSchema.parse(request)).toEqual(request);
    expect(OrchestratorResponseMessageSchema.parse(response)).toEqual(response);
    expect(OrchestratorRequestMessageSchema.safeParse(response).success).toBe(false);
    expect(OrchestratorResponseMessageSchema.safeParse(request).success).toBe(false);
  });

  it('go from the runner to the server and back', () => {
    expect(parseRunnerMessage(JSON.stringify(request))).toEqual(request);
    expect(parseServerMessage(JSON.stringify(response))).toEqual(response);
  });

  it('do not go the other way: a server asks no tool, a runner answers none', () => {
    expect(() => parseServerMessage(JSON.stringify(request))).toThrow();
    expect(() => parseRunnerMessage(JSON.stringify(response))).toThrow();
  });

  it.each([
    ['a request without correlation id', { ...request, requestId: undefined }],
    ['a request whose id is not a UUID', { ...request, requestId: 'tool-1' }],
    ['a request without session', { ...request, sessionId: undefined }],
    ['a request with an invalid body', { ...request, request: { op: 'stop_worker' } }],
    ['a request without body', { ...request, request: undefined }],
  ])('reject %s', (_name, message) => {
    expect(() => parseRunnerMessage(JSON.stringify(message))).toThrow();
  });

  it('reject a response without result', () => {
    expect(() => parseServerMessage(JSON.stringify({ ...response, result: undefined }))).toThrow();
  });
});

const caller: OrchestratorCallerInput = {
  status: 'running',
  role: 'orchestrator',
  projectId: PROJECT,
  ownerId: 'user-1',
  liveWorkers: 3,
};
const target: OrchestratorTargetInput = {
  status: 'running',
  role: 'worker',
  projectId: PROJECT,
  ownerId: 'user-1',
};
const WORKER_OPS: OrchestratorToolOp[] = ['message_worker', 'stop_worker', 'read_worker_output'];

describe('decideOrchestratorTool', () => {
  it('serves every tool of an orchestrator for a worker of its project and owner', () => {
    expect(decideOrchestratorTool(caller, 'list_workers', null)).toEqual({ allowed: true });
    expect(decideOrchestratorTool(caller, 'create_worker', null)).toEqual({ allowed: true });
    for (const op of WORKER_OPS) {
      expect(decideOrchestratorTool(caller, op, target)).toEqual({ allowed: true });
    }
  });

  it('gives no tool to a session that is not an orchestrator', () => {
    for (const role of ['worker', 'reviewer'] as const) {
      for (const op of ORCHESTRATOR_TOOL_OPS) {
        expect(decideOrchestratorTool({ ...caller, role }, op, target)).toEqual({
          allowed: false,
          code: 'forbidden',
        });
      }
    }
  });

  it('gives no tool to an orchestrator without project', () => {
    for (const op of ORCHESTRATOR_TOOL_OPS) {
      expect(decideOrchestratorTool({ ...caller, projectId: null }, op, target)).toEqual({
        allowed: false,
        code: 'forbidden',
      });
    }
    // Two sessions without project do not share one.
    expect(
      decideOrchestratorTool({ ...caller, projectId: null }, 'stop_worker', {
        ...target,
        projectId: null,
      }),
    ).toEqual({ allowed: false, code: 'forbidden' });
  });

  it.each(['stopped', 'crashed', 'failed'] as const)(
    'gives nothing to an orchestrator that %s',
    (status) => {
      for (const op of ORCHESTRATOR_TOOL_OPS) {
        expect(decideOrchestratorTool({ ...caller, status }, op, target)).toEqual({
          allowed: false,
          code: 'session_closed',
        });
      }
    },
  );

  it('serves an orchestrator in any state that still runs', () => {
    for (const status of ['waiting_permission', 'ready', 'running', 'provisioning'] as const) {
      for (const op of ORCHESTRATOR_TOOL_OPS) {
        expect(decideOrchestratorTool({ ...caller, status }, op, target)).toEqual({
          allowed: true,
        });
      }
    }
  });

  it('changes nothing for an orchestrator that is stopping (review of #37)', () => {
    // "Stop" was asked: the runner is still attached until it detaches.
    const stopping = { ...caller, status: 'stopping' as const };
    for (const op of ORCHESTRATOR_MUTATING_TOOL_OPS) {
      expect(decideOrchestratorTool(stopping, op, target)).toEqual({
        allowed: false,
        code: 'session_closed',
      });
    }
    // Not even a worker it has room for, nor one that is not found.
    expect(decideOrchestratorTool({ ...stopping, liveWorkers: 0 }, 'create_worker', null)).toEqual({
      allowed: false,
      code: 'session_closed',
    });
    expect(decideOrchestratorTool(stopping, 'stop_worker', null)).toEqual({
      allowed: false,
      code: 'session_closed',
    });
  });

  it('still lets an orchestrator that is stopping read', () => {
    const stopping = { ...caller, status: 'stopping' as const };
    expect(decideOrchestratorTool(stopping, 'list_workers', null)).toEqual({ allowed: true });
    expect(decideOrchestratorTool(stopping, 'read_worker_output', target)).toEqual({
      allowed: true,
    });
    expect(decideOrchestratorTool(stopping, 'read_worker_output', null)).toEqual({
      allowed: false,
      code: 'not_found',
    });
  });

  it('names the tools that change something', () => {
    expect(ORCHESTRATOR_MUTATING_TOOL_OPS).toEqual([
      'create_worker',
      'message_worker',
      'stop_worker',
    ]);
    for (const op of ORCHESTRATOR_TOOL_OPS) {
      expect(isMutatingOrchestratorTool(op)).toBe(
        op !== 'list_workers' && op !== 'read_worker_output',
      );
    }
  });

  it.each([
    ['no such session', null],
    ['a worker of another project', { ...target, projectId: OTHER_WORKER }],
    ['a worker without project', { ...target, projectId: null }],
    ['a worker of another user', { ...target, ownerId: 'user-2' }],
    ['an orchestrator session, itself included', { ...target, role: 'orchestrator' as const }],
    ['a reviewer session', { ...target, role: 'reviewer' as const }],
  ])('answers not_found for %s, whatever the tool', (_name, other) => {
    for (const op of WORKER_OPS) {
      expect(decideOrchestratorTool(caller, op, other)).toEqual({
        allowed: false,
        code: 'not_found',
      });
    }
  });

  it('answers not_found before worker_closed, so nothing leaks about another project', () => {
    expect(
      decideOrchestratorTool(caller, 'message_worker', {
        ...target,
        projectId: OTHER_WORKER,
        status: 'stopped',
      }),
    ).toEqual({ allowed: false, code: 'not_found' });
  });

  it.each(['stopping', 'stopped', 'crashed', 'failed'] as const)(
    'sends no message to a worker that is %s, but stops and reads it',
    (status) => {
      expect(decideOrchestratorTool(caller, 'message_worker', { ...target, status })).toEqual({
        allowed: false,
        code: 'worker_closed',
      });
      expect(decideOrchestratorTool(caller, 'stop_worker', { ...target, status })).toEqual({
        allowed: true,
      });
      expect(decideOrchestratorTool(caller, 'read_worker_output', { ...target, status })).toEqual({
        allowed: true,
      });
    },
  );

  it('messages a worker in any state that still runs', () => {
    const alive: SessionStatus[] = ['provisioning', 'ready', 'running', 'waiting_permission'];
    for (const status of alive) {
      expect(decideOrchestratorTool(caller, 'message_worker', { ...target, status })).toEqual({
        allowed: true,
      });
    }
  });

  it('creates workers up to the limit, and no further', () => {
    const at = (liveWorkers: number) =>
      decideOrchestratorTool({ ...caller, liveWorkers }, 'create_worker', null);
    expect(at(0)).toEqual({ allowed: true });
    expect(at(MAX_ORCHESTRATOR_LIVE_WORKERS - 1)).toEqual({ allowed: true });
    expect(at(MAX_ORCHESTRATOR_LIVE_WORKERS)).toEqual({ allowed: false, code: 'limit_reached' });
    expect(at(MAX_ORCHESTRATOR_LIVE_WORKERS + 5)).toEqual({
      allowed: false,
      code: 'limit_reached',
    });
  });

  it('applies a lower limit a server chose, and the limit only to creations', () => {
    const full = { ...caller, liveWorkers: 4 };
    expect(decideOrchestratorTool(full, 'create_worker', null, 4)).toEqual({
      allowed: false,
      code: 'limit_reached',
    });
    expect(decideOrchestratorTool(full, 'create_worker', null, 5)).toEqual({ allowed: true });
    expect(decideOrchestratorTool(full, 'list_workers', null, 4)).toEqual({ allowed: true });
    expect(decideOrchestratorTool(full, 'message_worker', target, 4)).toEqual({ allowed: true });
    expect(decideOrchestratorTool(full, 'create_worker', null, 0)).toEqual({
      allowed: false,
      code: 'limit_reached',
    });
  });

  it('never allows more than the protocol limit, whatever a server asks for', () => {
    const at = (liveWorkers: number, max: number) =>
      decideOrchestratorTool({ ...caller, liveWorkers }, 'create_worker', null, max);
    expect(at(MAX_ORCHESTRATOR_LIVE_WORKERS - 1, 1000)).toEqual({ allowed: true });
    expect(at(MAX_ORCHESTRATOR_LIVE_WORKERS, 1000)).toEqual({
      allowed: false,
      code: 'limit_reached',
    });
    expect(at(MAX_ORCHESTRATOR_LIVE_WORKERS, Infinity)).toEqual({
      allowed: false,
      code: 'limit_reached',
    });
  });

  it('refuses when the limit or the count is not a number, instead of allowing without limit', () => {
    const refused = { allowed: false, code: 'limit_reached' };
    // What a mistyped setting gives once read as a number.
    expect(decideOrchestratorTool(caller, 'create_worker', null, Number.NaN)).toEqual(refused);
    expect(
      decideOrchestratorTool({ ...caller, liveWorkers: Number.NaN }, 'create_worker', null),
    ).toEqual(refused);
    expect(decideOrchestratorTool(caller, 'create_worker', null, -1)).toEqual(refused);
    // The other tools do not depend on the limit.
    expect(decideOrchestratorTool(caller, 'list_workers', null, Number.NaN)).toEqual({
      allowed: true,
    });
  });

  it('ignores a target for the tools that name none', () => {
    const foreign = { ...target, ownerId: 'user-2' };
    expect(decideOrchestratorTool(caller, 'list_workers', foreign)).toEqual({ allowed: true });
    expect(decideOrchestratorTool(caller, 'create_worker', foreign)).toEqual({ allowed: true });
  });
});

const options = [
  { optionId: 'allow', kind: 'allow_once' },
  { optionId: 'always', kind: 'allow_always' },
  { optionId: 'deny', kind: 'reject_once' },
] as const;

describe('approval of the tools', () => {
  it('ranks the approval modes from the most cautious', () => {
    expect(APPROVAL_MODES.map((mode) => approvalModeRank(mode))).toEqual([0, 1, 2]);
    expect(approvalModeRank(DEFAULT_APPROVAL_MODE)).toBe(0);
    expect(approvalModeRank('auto_approve')).toBeGreaterThan(approvalModeRank('auto'));
  });

  it('names the most cautious mode that runs each tool without asking', () => {
    expect(ORCHESTRATOR_TOOL_MIN_APPROVAL_MODE).toEqual({
      list_workers: 'approve_for_me',
      read_worker_output: 'approve_for_me',
      create_worker: 'auto',
      message_worker: 'auto',
      stop_worker: 'auto_approve',
    });
    expect(Object.keys(ORCHESTRATOR_TOOL_MIN_APPROVAL_MODE).sort()).toEqual(
      [...ORCHESTRATOR_TOOL_OPS].sort(),
    );
  });

  it.each([
    ['approve_for_me', ['list_workers', 'read_worker_output']],
    ['auto', ['list_workers', 'read_worker_output', 'create_worker', 'message_worker']],
    ['auto_approve', [...ORCHESTRATOR_TOOL_OPS]],
  ] as [ApprovalMode, OrchestratorToolOp[]][])(
    'in %s, runs exactly %j without asking',
    (mode, allowed) => {
      for (const op of ORCHESTRATOR_TOOL_OPS) {
        const outcome = decideOrchestratorToolApproval(mode, op, options);
        expect(outcome.action).toBe(allowed.includes(op) ? 'allow' : 'ask');
      }
    },
  );

  it('allows with the one-time option, never a lasting one', () => {
    const outcome = decideOrchestratorToolApproval('auto', 'create_worker', options);
    expect(outcome).toMatchObject({
      action: 'allow',
      choice: { decision: 'allow', optionId: 'allow' },
    });
    // The same choice the shared permission rule makes for a request a mode allows.
    expect(outcome).toEqual(decideApproval('auto_approve', { toolKind: 'other', options }));
  });

  it('asks when the request offers no one-time allow, whatever the mode', () => {
    const lasting = [
      { optionId: 'always', kind: 'allow_always' },
      { optionId: 'deny', kind: 'reject_once' },
    ] as const;
    for (const mode of APPROVAL_MODES) {
      for (const op of ORCHESTRATOR_TOOL_OPS) {
        expect(decideOrchestratorToolApproval(mode, op, lasting)).toEqual({ action: 'ask' });
        expect(decideOrchestratorToolApproval(mode, op, [])).toEqual({ action: 'ask' });
      }
    }
  });
});

describe('capWorkerApprovalMode', () => {
  it('gives a worker the mode asked for when the orchestrator has at least that one', () => {
    expect(capWorkerApprovalMode('approve_for_me', 'approve_for_me')).toBe('approve_for_me');
    expect(capWorkerApprovalMode('approve_for_me', 'auto_approve')).toBe('approve_for_me');
    expect(capWorkerApprovalMode('auto', 'auto')).toBe('auto');
    expect(capWorkerApprovalMode('auto', 'auto_approve')).toBe('auto');
    expect(capWorkerApprovalMode('auto_approve', 'auto_approve')).toBe('auto_approve');
  });

  it('never gives a worker more than the orchestrator has', () => {
    expect(capWorkerApprovalMode('auto', 'approve_for_me')).toBe('approve_for_me');
    expect(capWorkerApprovalMode('auto_approve', 'approve_for_me')).toBe('approve_for_me');
    expect(capWorkerApprovalMode('auto_approve', 'auto')).toBe('auto');
    for (const requested of [...APPROVAL_MODES, null]) {
      for (const own of APPROVAL_MODES) {
        expect(approvalModeRank(capWorkerApprovalMode(requested, own))).toBeLessThanOrEqual(
          approvalModeRank(own),
        );
      }
    }
  });

  it('gives the orchestrator own mode when the tool asks for none', () => {
    for (const own of APPROVAL_MODES) expect(capWorkerApprovalMode(null, own)).toBe(own);
  });
});

const prompt = (text: string, source?: unknown): EventBody =>
  ({
    type: 'user.message',
    payload: { commandId: COMMAND, text, ...(source === undefined ? {} : { source }) },
  }) as EventBody;
const delta = (messageId: string, text: string, turnId = 't-1'): EventBody => ({
  type: 'assistant.delta',
  payload: { turnId, messageId, text },
});
const toolCall = (toolCallId: string, title: string): EventBody => ({
  type: 'tool.call',
  payload: { turnId: 't-1', toolCallId, name: 'Bash', title, kind: 'execute', input: {} },
});
const toolResult = (toolCallId: string, status: 'completed' | 'failed'): EventBody => ({
  type: 'tool.result',
  payload: { turnId: 't-1', toolCallId, status, output: 'out', truncated: false, blobKey: null },
});
const asked = (requestId: string, title: string): EventBody => ({
  type: 'permission.requested',
  payload: {
    turnId: 't-1',
    requestId,
    toolCallId: null,
    title,
    description: null,
    options: [{ optionId: 'allow', label: 'Allow', kind: 'allow_once' }],
  },
});
const answered = (requestId: string): EventBody => ({
  type: 'permission.resolved',
  payload: { turnId: 't-1', requestId, decision: 'allow', optionId: 'allow', source: 'user' },
});
const turnEnd: EventBody = {
  type: 'turn.completed',
  payload: { turnId: 't-1', stopReason: 'end_turn', usage: null },
};
const recovering = (lastStoredSeq: number): EventBody => ({
  type: 'session.recovering',
  payload: { lastStoredSeq, message: 'The runner lost its buffer.' },
});

/** A registry without any secret. */
const NO_SECRETS = new SecretRedactor();

/**
 * Reads the kinds and texts of a worker's output.
 *
 * @param bodies - The worker's events.
 * @param maxChars - Most characters to return.
 * @returns One `[kind, text]` pair per entry.
 */
function output(
  bodies: EventBody[],
  maxChars?: number,
  redactor: SecretRedactor = NO_SECRETS,
): [string, string][] {
  return fold(numbered(bodies), redactor, maxChars).entries.map((item) => [item.kind, item.text]);
}

/**
 * Reads the output of a worker whose runner redacts its text as a stream,
 * and checks that none of its text was left out.
 *
 * @param events - The worker's events.
 * @param redactor - The server's registry.
 * @param maxChars - Most characters to return.
 * @returns The entries and whether they are a part of the output.
 */
function fold(
  events: readonly SessionEvent[],
  redactor: SecretRedactor,
  maxChars?: number,
): Pick<WorkerOutputView, 'entries' | 'truncated'> {
  const { textOmitted, ...view } = recentWorkerOutput(events, {
    redactor,
    streamRedacted: true,
    maxChars,
  });
  expect(textOmitted).toBe(false);
  return view;
}

/**
 * Reads a worker's output with a registry that holds no secret.
 *
 * @param events - The worker's events.
 * @param maxChars - Most characters to return.
 * @returns The output.
 */
function read(
  events: readonly SessionEvent[],
  maxChars?: number,
): Pick<WorkerOutputView, 'entries' | 'truncated'> {
  return fold(events, NO_SECRETS, maxChars);
}

/** A value the server knows as a secret, for example a repository token of a worker. */
const SECRET = 'ghp_0123456789abcdefghij';

/**
 * Builds a registry that knows {@link SECRET}.
 *
 * @returns The redactor.
 */
function secrets(): SecretRedactor {
  const redactor = new SecretRedactor();
  redactor.add(SECRET);
  return redactor;
}

describe('recentWorkerOutput', () => {
  it('is empty for a worker that said nothing', () => {
    expect(read([])).toEqual({ entries: [], truncated: false });
  });

  it('tells who wrote a prompt', () => {
    expect(
      output([
        prompt('typed'),
        prompt('from above', { kind: 'orchestrator', sessionId: ORCHESTRATOR }),
        prompt('fix the build', {
          kind: 'merge_conflict',
          pullRequestNumber: 95,
          baseRef: 'main',
          attempt: 1,
        }),
        prompt('a worker waits', {
          kind: 'worker_waiting',
          sessionId: WORKER,
          title: 'speed-trap',
          reason: 'idle',
          notificationId: null,
        }),
      ]),
    ).toEqual([
      ['user_prompt', 'typed'],
      ['orchestrator_prompt', 'from above'],
      ['automatic_prompt', 'fix the build'],
      ['automatic_prompt', 'a worker waits'],
    ]);
  });

  it('joins the chunks of one message, and starts an entry for another', () => {
    expect(
      output([delta('m-1', 'Je lance '), delta('m-1', 'la plateforme.'), delta('m-2', 'Fait.')]),
    ).toEqual([
      ['assistant', 'Je lance la plateforme.'],
      ['assistant', 'Fait.'],
    ]);
  });

  it('keeps the order of the conversation when a tool call cuts a message', () => {
    expect(
      output([delta('m-1', 'Avant. '), toolCall('c-1', 'npm test'), delta('m-1', 'Après.')]),
    ).toEqual([
      ['assistant', 'Avant. '],
      ['tool', 'npm test'],
      ['assistant', 'Après.'],
    ]);
  });

  it('does not join messages of two turns that share an id', () => {
    expect(output([delta('m-1', 'un'), delta('m-1', 'deux', 't-2')])).toEqual([
      ['assistant', 'un'],
      ['assistant', 'deux'],
    ]);
  });

  it('shows a tool call by its latest title, and says when it failed', () => {
    const renamed: EventBody = {
      type: 'tool.updated',
      payload: { turnId: 't-1', toolCallId: 'c-1', title: 'Write r5.md' },
    };
    const untitled: EventBody = {
      type: 'tool.updated',
      payload: { turnId: 't-1', toolCallId: 'c-2', command: 'npm test' },
    };
    expect(
      output([
        toolCall('c-1', 'Preparing file…'),
        renamed,
        toolResult('c-1', 'completed'),
        toolCall('c-2', 'npm test'),
        untitled,
        toolResult('c-2', 'failed'),
      ]),
    ).toEqual([
      ['tool', 'Write r5.md'],
      ['tool', 'npm test (failed)'],
    ]);
  });

  it('leaves out reasoning, tool inputs and outputs, plans and tasks', () => {
    const reasoning: EventBody = {
      type: 'reasoning.delta',
      payload: { turnId: 't-1', messageId: 'r-1', text: 'thinking' },
    };
    const plan: EventBody = {
      type: 'plan.updated',
      payload: { turnId: 't-1', planId: 'plan', entries: [], explanation: 'secret plan' },
    };
    const entries = output([
      reasoning,
      plan,
      toolCall('c-1', 'Run it'),
      toolResult('c-1', 'completed'),
    ]);
    expect(entries).toEqual([['tool', 'Run it']]);
    expect(JSON.stringify(entries)).not.toContain('out');
  });

  it('shows a permission request only while it waits', () => {
    const waiting = [delta('m-1', 'Je lance.'), asked('p-1', 'Run `docker compose up -d`')];
    expect(output(waiting)).toEqual([
      ['assistant', 'Je lance.'],
      ['permission', 'Run `docker compose up -d`'],
    ]);
    expect(output([...waiting, answered('p-1')])).toEqual([['assistant', 'Je lance.']]);
    expect(output([...waiting, answered('p-other')])).toHaveLength(2);
  });

  it.each([
    ['its turn ends', turnEnd],
    ['the session is detached', { type: 'session.detached', payload: { reason: 'stop' } }],
    ['the session stops', { type: 'session.stopped', payload: { reason: 'user' } }],
    [
      'the session fails',
      { type: 'session.failed', payload: { reason: 'protocol_error', message: 'm' } },
    ],
  ] as [string, EventBody][])(
    'drops a permission request that still waited when %s',
    (_name, end) => {
      expect(
        output([asked('p-1', 'Run it'), asked('p-2', 'Run that'), delta('m-1', 'ok'), end]),
      ).toEqual([['assistant', 'ok']]);
    },
  );

  it('drops abandoned permissions when the runner recovers and becomes ready', () => {
    const waiting = [delta('m-1', 'Saved output.'), asked('old', 'Run the lost turn?')];
    const recovered = [
      ...waiting,
      recovering(waiting.length),
      {
        type: 'session.ready',
        payload: { workdir: '/data/workspace', driver: 'fake', runnerVersion: 'test' },
      } satisfies EventBody,
    ];
    expect(output(recovered)).toEqual([['assistant', 'Saved output.']]);
    expect(output([...recovered, asked('new', 'Run the new turn?')])).toEqual([
      ['assistant', 'Saved output.'],
      ['permission', 'Run the new turn?'],
    ]);
  });

  it('shows errors', () => {
    const error: EventBody = {
      type: 'agent.error',
      payload: { turnId: 't-1', message: 'Clone failed', code: 'clone_failed', fatal: false },
    };
    expect(output([error])).toEqual([['error', 'Clone failed']]);
  });

  it('skips chunks without text', () => {
    expect(output([delta('m-1', ''), prompt('go')])).toEqual([['user_prompt', 'go']]);
  });

  it('carries the seq and time of the event an entry starts at', () => {
    const events = numbered([prompt('go'), delta('m-1', 'a'), delta('m-1', 'b')]);
    expect(read(events).entries).toEqual([
      { seq: 1, ts: TS, kind: 'user_prompt', text: 'go', truncated: false },
      { seq: 2, ts: TS, kind: 'assistant', text: 'ab', truncated: false },
    ]);
  });

  it('keeps the newest entries within the characters asked for', () => {
    const bodies = [prompt('aaaa'), delta('m-1', 'bbbb'), delta('m-2', 'cccc')];
    expect(read(numbered(bodies), 8)).toEqual({
      entries: [
        { seq: 2, ts: TS, kind: 'assistant', text: 'bbbb', truncated: false },
        { seq: 3, ts: TS, kind: 'assistant', text: 'cccc', truncated: false },
      ],
      truncated: true,
    });
    expect(read(numbered(bodies), 12).truncated).toBe(false);
  });

  it('keeps the end of an entry that does not fit, and marks it', () => {
    const bodies = [delta('m-1', 'début '), delta('m-1', 'milieu '), delta('m-1', 'fin.')];
    expect(read(numbered(bodies), 4)).toEqual({
      entries: [{ seq: 1, ts: TS, kind: 'assistant', text: 'fin.', truncated: true }],
      truncated: false,
    });
    // The oldest entry kept takes what is left of the budget.
    expect(output([prompt('0123456789'), delta('m-1', 'abcd')], 7)).toEqual([
      ['user_prompt', '789'],
      ['assistant', 'abcd'],
    ]);
  });

  it('cuts one entry to its own limit, keeping its end', () => {
    const long = `${'x'.repeat(MAX_ORCHESTRATOR_OUTPUT_ENTRY_CHARS)}FIN`;
    const result = read(numbered([delta('m-1', long)]), MAX_ORCHESTRATOR_OUTPUT_CHARS);
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0]?.text).toHaveLength(MAX_ORCHESTRATOR_OUTPUT_ENTRY_CHARS);
    expect(result.entries[0]?.text.endsWith('FIN')).toBe(true);
    expect(result.entries[0]?.truncated).toBe(true);
    expect(result.truncated).toBe(false);
  });

  it('never cuts a surrogate pair in half', () => {
    const tree = '\u{1F384}';
    const result = read(numbered([delta('m-1', `a${tree}bc`)]), 3);
    expect(result.entries[0]?.text).toBe('bc');
    expect(read(numbered([delta('m-1', `a${tree}bc`)]), 4).entries[0]?.text).toBe(`${tree}bc`);
    // Nothing fits one code unit of a pair: the entry is left out, and that is said.
    expect(read(numbered([delta('m-1', tree)]), 1)).toEqual({
      entries: [],
      truncated: true,
    });
  });

  it('returns at most 200 entries, the newest', () => {
    const many = Array.from({ length: MAX_ORCHESTRATOR_OUTPUT_ENTRIES + 3 }, (_item, index) =>
      prompt(`p${index}`),
    );
    const result = read(numbered(many), MAX_ORCHESTRATOR_OUTPUT_CHARS);
    expect(result.entries).toHaveLength(MAX_ORCHESTRATOR_OUTPUT_ENTRIES);
    expect(result.truncated).toBe(true);
    expect(result.entries[0]?.text).toBe('p3');
    expect(result.entries.at(-1)?.text).toBe(`p${MAX_ORCHESTRATOR_OUTPUT_ENTRIES + 2}`);
  });

  it('returns nothing for a budget of zero or less, and never more than the limit', () => {
    expect(read(numbered([prompt('go')]), 0)).toEqual({
      entries: [],
      truncated: true,
    });
    expect(read(numbered([prompt('go')]), -5)).toEqual({
      entries: [],
      truncated: true,
    });
    expect(read([], 0)).toEqual({ entries: [], truncated: false });
    // A budget that is not a number returns nothing, not everything.
    expect(read(numbered([prompt('go')]), Number.NaN)).toEqual({
      entries: [],
      truncated: true,
    });
    const chunk = 'y'.repeat(MAX_ORCHESTRATOR_OUTPUT_ENTRY_CHARS);
    const huge = Array.from({ length: 12 }, (_item, index) => delta(`m-${index}`, chunk));
    for (const budget of [Number.MAX_SAFE_INTEGER, Infinity]) {
      const result = read(numbered(huge), budget);
      const total = result.entries.reduce((sum, item) => sum + item.text.length, 0);
      expect(total).toBe(MAX_ORCHESTRATOR_OUTPUT_CHARS);
      expect(result.truncated).toBe(true);
    }
  });

  it('asks for 12,000 characters by default', () => {
    expect(DEFAULT_ORCHESTRATOR_OUTPUT_CHARS).toBe(12_000);
    const chunk = 'z'.repeat(5000);
    const result = read(numbered([delta('m-1', chunk), delta('m-2', chunk), delta('m-3', chunk)]));
    expect(result.entries.map((item) => item.text.length)).toEqual([2000, 5000, 5000]);
  });

  it('redacts a secret that spans two chunks of one message (review of #37)', () => {
    const redactor = secrets();
    const chunks = [
      delta('m-1', `The token is ${SECRET.slice(0, 14)}`),
      delta('m-1', `${SECRET.slice(14)}, keep it.`),
    ];
    // Stored chunk by chunk, neither holds the whole value: redacting each event misses it.
    for (const chunk of chunks) {
      expect(redactor.redactEventPayload(chunk.type, chunk.payload)).toEqual(chunk.payload);
    }
    const result = fold(numbered(chunks), redactor);
    expect(result.entries.map((item) => item.text)).toEqual([`The token is ${REDACTED}, keep it.`]);
    expect(JSON.stringify(result)).not.toContain(SECRET);
  });

  it('redacts before it cuts, so no half of a secret is left at the cut', () => {
    const redactor = secrets();
    const bodies = [
      delta('m-1', `x${SECRET.slice(0, 12)}`),
      delta('m-1', `${SECRET.slice(12)} is the token`),
    ];
    // Cut first, these 20 characters would start inside the secret.
    const result = fold(numbered(bodies), redactor, 20);
    expect(result.entries).toEqual([
      { seq: 1, ts: TS, kind: 'assistant', text: 'dacted] is the token', truncated: true },
    ]);
    expect(JSON.stringify(result)).not.toContain(SECRET.slice(14));
  });

  it('counts the redacted text against the limits: a replacement can be longer than the secret', () => {
    const short = 'tok_1234';
    const redactor = new SecretRedactor();
    redactor.add(short);
    expect(REDACTED.length).toBeGreaterThan(short.length);
    const text = short.repeat(MAX_ORCHESTRATOR_OUTPUT_ENTRY_CHARS / short.length);
    const result = fold(numbered([delta('m-1', text)]), redactor, MAX_ORCHESTRATOR_OUTPUT_CHARS);
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0]?.text).toHaveLength(MAX_ORCHESTRATOR_OUTPUT_ENTRY_CHARS);
    expect(result.entries[0]?.truncated).toBe(true);
    expect(result.entries[0]?.text).not.toContain(short);
    expect(OrchestratorOutputEntrySchema.safeParse(result.entries[0]).success).toBe(true);
  });

  it('redacts every kind of entry', () => {
    const error: EventBody = {
      type: 'agent.error',
      payload: { turnId: 't-1', message: `Failed with ${SECRET}`, code: null, fatal: false },
    };
    expect(
      output(
        [
          prompt(`Use ${SECRET}`),
          toolCall('c-1', `echo ${SECRET}`),
          asked('p-1', `Run with ${SECRET}?`),
          error,
        ],
        undefined,
        secrets(),
      ),
    ).toEqual([
      ['user_prompt', `Use ${REDACTED}`],
      ['tool', `echo ${REDACTED}`],
      ['permission', `Run with ${REDACTED}?`],
      ['error', `Failed with ${REDACTED}`],
    ]);
  });

  it('returns a message whole when a secret spans two runs of it that another entry separates', () => {
    const redactor = secrets();
    // A prompt queued while the agent writes lands between two chunks of one message.
    const bodies = [
      delta('m-1', `The token is ${SECRET.slice(0, 14)}`),
      prompt('et ensuite ?'),
      delta('m-1', `${SECRET.slice(14)}, keep it.`),
    ];
    const result = fold(numbered(bodies), redactor);
    expect(result.entries.map((item) => [item.seq, item.kind, item.text])).toEqual([
      [1, 'assistant', `The token is ${REDACTED}, keep it.`],
      [2, 'user_prompt', 'et ensuite ?'],
    ]);
    // Neither half is anywhere in the answer.
    expect(JSON.stringify(result)).not.toContain(SECRET.slice(0, 14));
    expect(JSON.stringify(result)).not.toContain(SECRET.slice(14));
  });

  it('keeps the runs of a message apart when no secret spans them', () => {
    expect(
      output(
        [delta('m-1', 'Avant. '), prompt('et ensuite ?'), delta('m-1', 'Après.')],
        undefined,
        secrets(),
      ),
    ).toEqual([
      ['assistant', 'Avant. '],
      ['user_prompt', 'et ensuite ?'],
      ['assistant', 'Après.'],
    ]);
    // A secret inside one run is redacted there, and the runs stay apart.
    expect(
      output(
        [delta('m-1', `Token ${SECRET}. `), toolCall('c-1', 'Run it'), delta('m-1', 'Done.')],
        undefined,
        secrets(),
      ),
    ).toEqual([
      ['assistant', `Token ${REDACTED}. `],
      ['tool', 'Run it'],
      ['assistant', 'Done.'],
    ]);
  });

  describe('given the last events of a log, not the whole log', () => {
    const from = (seq: number, bodies: EventBody[]): SessionEvent[] =>
      bodies.map((body, index) => ({ ...body, seq: seq + index, ts: TS }));
    const turnStart: EventBody = { type: 'turn.started', payload: { turnId: 't-1' } };
    const usage: EventBody = {
      type: 'usage.updated',
      payload: { driver: 'claude-code', accountLabel: null, planLabel: null, meters: [] },
    };
    // The end of a token whose beginning is in an event before the window.
    const tail = `${SECRET.slice(14)} is the end of a token.`;

    it('hides the end of a secret at the beginning of the first text: its start is missing', () => {
      const bodies = [
        delta('m-1', tail),
        delta('m-1', ' More.'),
        toolCall('c-1', 'Run it'),
        delta('m-2', 'Fait.'),
        turnEnd,
      ];
      const result = fold(from(500, bodies), secrets());
      expect(result).toEqual({
        entries: [
          {
            seq: 500,
            ts: TS,
            kind: 'assistant',
            text: `${REDACTED} is the end of a token. More.`,
            truncated: false,
          },
          { seq: 502, ts: TS, kind: 'tool', text: 'Run it', truncated: false },
          { seq: 503, ts: TS, kind: 'assistant', text: 'Fait.', truncated: false },
        ],
        truncated: true,
      });
      expect(JSON.stringify(result)).not.toContain(SECRET.slice(14));
      // The same events from seq 1 are a whole log: nothing came before that text.
      expect(fold(from(1, bodies), secrets()).entries[0]?.text).toBe(`${tail} More.`);
    });

    it('hides it too when other events of its turn come before it in the window', () => {
      // The chunk before these may hold the first half of the secret.
      for (const before of [
        usage,
        toolResult('c-0', 'completed'),
        prompt('go'),
        toolCall('c-0', 'x'),
      ]) {
        const result = fold(from(500, [before, delta('m-1', tail), turnEnd]), secrets());
        expect(result.entries.at(-1)?.text).toBe(`${REDACTED} is the end of a token.`);
        expect(result.truncated).toBe(true);
        expect(JSON.stringify(result)).not.toContain(SECRET.slice(14));
      }
    });

    it('leaves the first text as it is when the window holds the start of its turn', () => {
      expect(
        fold(from(500, [prompt('go'), turnStart, delta('m-1', tail), turnEnd]), secrets()),
      ).toEqual({
        entries: [
          { seq: 500, ts: TS, kind: 'user_prompt', text: 'go', truncated: false },
          // Nothing of that message can be before the window: this is not the end of a secret.
          { seq: 502, ts: TS, kind: 'assistant', text: tail, truncated: false },
        ],
        truncated: true,
      });
    });

    it('only doubts the beginning of the first text: what follows began inside the window', () => {
      const result = fold(
        from(500, [
          delta('m-1', tail),
          delta('m-2', tail),
          toolCall('c-1', 'Run'),
          delta('m-3', 'Trois.'),
          turnEnd,
        ]),
        secrets(),
      );
      expect(result.entries.map((item) => item.text)).toEqual([
        `${REDACTED} is the end of a token.`,
        tail,
        'Run',
        'Trois.',
      ]);
    });

    it('returns the text whole when the end of a secret spans its first two runs', () => {
      // Four characters of the token, a queued prompt, then the last six.
      const result = fold(
        from(500, [
          delta('m-1', SECRET.slice(14, 18)),
          prompt('et ensuite ?'),
          delta('m-1', `${SECRET.slice(18)} suite`),
          turnEnd,
        ]),
        secrets(),
      );
      expect(result.entries.map((item) => [item.seq, item.kind, item.text])).toEqual([
        [500, 'assistant', `${REDACTED} suite`],
        [501, 'user_prompt', 'et ensuite ?'],
      ]);
      expect(JSON.stringify(result)).not.toContain(SECRET.slice(14, 18));
      expect(JSON.stringify(result)).not.toContain(SECRET.slice(18));
    });

    it('returns the text whole when a whole secret spans the first run and a later one', () => {
      const result = fold(
        from(500, [
          delta('m-1', `end of something. Token ${SECRET.slice(0, 14)}`),
          prompt('et ensuite ?'),
          delta('m-1', `${SECRET.slice(14)} done.`),
          turnEnd,
        ]),
        secrets(),
      );
      expect(result.entries.map((item) => [item.kind, item.text])).toEqual([
        ['assistant', `end of something. Token ${REDACTED} done.`],
        ['user_prompt', 'et ensuite ?'],
      ]);
      expect(result.truncated).toBe(true);
    });

    it('says that older output was left out, even when everything it was given fits (review of #37)', () => {
      // The server passes the last events only: what came before seq 500 is not here.
      expect(fold(from(500, [prompt('go'), toolCall('c-1', 'Run')]), secrets())).toEqual({
        entries: [
          { seq: 500, ts: TS, kind: 'user_prompt', text: 'go', truncated: false },
          { seq: 501, ts: TS, kind: 'tool', text: 'Run', truncated: false },
        ],
        truncated: true,
      });
      expect(fold(from(2, [prompt('go')]), secrets()).truncated).toBe(true);
      // A whole log, from its first event, left nothing out.
      expect(fold(from(1, [prompt('go')]), secrets()).truncated).toBe(false);
      expect(fold([], secrets()).truncated).toBe(false);
    });
  });

  describe('given events with some missing in between', () => {
    const at = (seq: number, body: EventBody): SessionEvent => ({ ...body, seq, ts: TS });
    const turnStart: EventBody = { type: 'turn.started', payload: { turnId: 't-1' } };

    it('says that output was left out', () => {
      const result = fold([at(1, prompt('un')), at(3, prompt('trois'))], secrets());
      expect(result.entries.map((item) => item.text)).toEqual(['un', 'trois']);
      expect(result.truncated).toBe(true);
    });

    it('does not join text across the hole: each side may have lost a part of a secret', () => {
      const result = fold(
        [
          at(1, turnStart),
          at(2, delta('m-1', `Token ${SECRET.slice(0, 8)}`)),
          // seq 3, the middle of the token, is missing.
          at(4, delta('m-1', `${SECRET.slice(16)} done.`)),
          at(5, delta('m-2', 'Suite.')),
          at(6, turnEnd),
        ],
        secrets(),
      );
      // Before the hole the text loses its end, after it its beginning.
      expect(result.entries.map((item) => [item.seq, item.text])).toEqual([
        [2, `Token ${REDACTED}`],
        [4, `${REDACTED} done.`],
        [5, 'Suite.'],
      ]);
      expect(result.truncated).toBe(true);
    });

    it('trusts the text after the hole when its turn starts after the hole', () => {
      const end = `${SECRET.slice(14)} fin.`;
      const result = fold(
        [at(1, prompt('un')), at(7, turnStart), at(8, delta('m-1', end)), at(9, turnEnd)],
        secrets(),
      );
      expect(result.entries.map((item) => item.text)).toEqual(['un', end]);
    });

    it('forgets the turns that started before the hole', () => {
      const result = fold(
        [
          at(1, turnStart),
          at(2, prompt('un')),
          at(9, delta('m-1', `${SECRET.slice(14)} fin.`)),
          at(10, turnEnd),
        ],
        secrets(),
      );
      expect(result.entries.map((item) => item.text)).toEqual(['un', `${REDACTED} fin.`]);
    });
  });

  describe('across the messages of one turn', () => {
    const turnStart: EventBody = { type: 'turn.started', payload: { turnId: 't-1' } };

    it('returns the text whole when a secret spans two messages that a tool call separates', () => {
      // The Claude driver starts a new message id when a tool call first appears: should one
      // ever arrive in the middle of a text, the two halves are two messages.
      const bodies = [
        turnStart,
        delta('m-1', `Token ${SECRET.slice(0, 14)}`),
        toolCall('c-1', 'Run it'),
        delta('m-2', `${SECRET.slice(14)} fin.`),
        turnEnd,
      ];
      const result = fold(numbered(bodies), secrets());
      expect(result.entries.map((item) => [item.seq, item.kind, item.text])).toEqual([
        [2, 'assistant', `Token ${REDACTED} fin.`],
        [3, 'tool', 'Run it'],
      ]);
      expect(JSON.stringify(result)).not.toContain(SECRET.slice(0, 14));
      expect(JSON.stringify(result)).not.toContain(SECRET.slice(14));
    });

    it('does so when the secret is still being written', () => {
      expect(
        output(
          [
            turnStart,
            delta('m-1', `Token ${SECRET.slice(0, 8)}`),
            toolCall('c-1', 'Run it'),
            delta('m-2', SECRET.slice(8, 16)),
          ],
          undefined,
          secrets(),
        ),
      ).toEqual([
        ['assistant', `Token ${REDACTED}`],
        ['tool', 'Run it'],
      ]);
    });

    it('does so when a secret spans three runs', () => {
      expect(
        output(
          [
            turnStart,
            delta('m-1', `Token ${SECRET.slice(0, 8)}`),
            prompt('un'),
            delta('m-1', SECRET.slice(8, 16)),
            toolCall('c-1', 'Run it'),
            delta('m-2', `${SECRET.slice(16)}.`),
            turnEnd,
          ],
          undefined,
          secrets(),
        ),
      ).toEqual([
        ['assistant', `Token ${REDACTED}.`],
        ['user_prompt', 'un'],
        ['tool', 'Run it'],
      ]);
    });

    it('keeps the messages apart when no secret spans them', () => {
      expect(
        output(
          [
            turnStart,
            delta('m-1', `Token ${SECRET}. `),
            toolCall('c-1', 'Run it'),
            delta('m-2', 'Fait.'),
            turnEnd,
          ],
          undefined,
          secrets(),
        ),
      ).toEqual([
        ['assistant', `Token ${REDACTED}. `],
        ['tool', 'Run it'],
        ['assistant', 'Fait.'],
      ]);
    });

    it('never joins the text of two turns: a turn does not continue the one before', () => {
      const second: EventBody = { type: 'turn.started', payload: { turnId: 't-2' } };
      expect(
        output(
          [
            turnStart,
            delta('m-1', `Token ${SECRET.slice(0, 14)}`),
            turnEnd,
            second,
            delta('m-1', `${SECRET.slice(14)} fin.`, 't-2'),
          ],
          undefined,
          secrets(),
        ),
      ).toEqual([
        ['assistant', `Token ${SECRET.slice(0, 14)}`],
        ['assistant', `${SECRET.slice(14)} fin.`],
      ]);
    });

    it('treats text as cut short when the next turn writes without the turn having ended', () => {
      // No turn.completed for t-1 in the log: nothing says its agent finished.
      expect(
        output(
          [
            turnStart,
            delta('m-1', `Token ${SECRET.slice(0, 14)}`),
            delta('m-9', 'Autre tour.', 't-2'),
          ],
          undefined,
          secrets(),
        ),
      ).toEqual([
        ['assistant', `Token ${REDACTED}`],
        ['assistant', 'Autre tour.'],
      ]);
    });
  });

  describe('while the worker is still writing', () => {
    const turnStart: EventBody = { type: 'turn.started', payload: { turnId: 't-1' } };
    const head = `The token is ${SECRET.slice(0, 20)}`;

    it('hides the start of a secret at the end of the text: the rest may come next', () => {
      // All but the last four characters of the token are stored; the next chunk is not yet.
      const result = fold(numbered([turnStart, delta('m-1', head)]), secrets());
      expect(result.entries.map((item) => item.text)).toEqual([`The token is ${REDACTED}`]);
      expect(JSON.stringify(result)).not.toContain(SECRET.slice(0, 8));
    });

    it('leaves the text as it is once the agent ended its turn itself: it wrote all it meant to', () => {
      expect(output([turnStart, delta('m-1', head), turnEnd], undefined, secrets())).toEqual([
        ['assistant', head],
      ]);
      // Also when the session ends afterwards.
      const detached: EventBody = { type: 'session.detached', payload: { reason: 'stop' } };
      expect(
        output([turnStart, delta('m-1', head), turnEnd, detached], undefined, secrets()),
      ).toEqual([['assistant', head]]);
    });

    it.each(['cancelled', 'error', 'max_tokens', 'refusal'] as const)(
      'keeps hiding it when the turn was cut short: %s (review of #37)',
      (stopReason) => {
        const cut: EventBody = {
          type: 'turn.completed',
          payload: { turnId: 't-1', stopReason, usage: null },
        };
        const result = fold(numbered([turnStart, delta('m-1', head), cut]), secrets());
        expect(result.entries.map((item) => item.text)).toEqual([`The token is ${REDACTED}`]);
        expect(JSON.stringify(result)).not.toContain(SECRET.slice(0, 8));
      },
    );

    it.each([
      ['detached', { type: 'session.detached', payload: { reason: 'stop_requested' } }],
      ['stopped', { type: 'session.stopped', payload: { reason: 'user' } }],
      [
        'crashed',
        {
          type: 'session.crashed',
          payload: { reason: 'oom_killed', exitCode: 137, oomKilled: true, message: 'm' },
        },
      ],
      ['failed', { type: 'session.failed', payload: { reason: 'protocol_error', message: 'm' } }],
    ] as [string, EventBody][])(
      'keeps hiding it when the session was %s while the agent wrote',
      (_name, end) => {
        expect(output([turnStart, delta('m-1', head), end], undefined, secrets())).toEqual([
          ['assistant', `The token is ${REDACTED}`],
        ]);
      },
    );

    it('leaves a turn that another turn completed around it alone', () => {
      const other: EventBody = {
        type: 'turn.completed',
        payload: { turnId: 't-0', stopReason: 'end_turn', usage: null },
      };
      // t-1 is still being written: the end of another turn says nothing about it.
      expect(output([turnStart, delta('m-1', head), other], undefined, secrets())).toEqual([
        ['assistant', `The token is ${REDACTED}`],
      ]);
    });

    it('returns a message whole when a secret still being written spans two runs of it (review of #37)', () => {
      // A prompt is queued between two chunks, and the token is not complete yet.
      const bodies = [
        turnStart,
        delta('m-1', `The token is ${SECRET.slice(0, 8)}`),
        prompt('et ensuite ?'),
        delta('m-1', SECRET.slice(8, 16)),
      ];
      const result = fold(numbered(bodies), secrets());
      expect(result.entries.map((item) => [item.seq, item.kind, item.text])).toEqual([
        [2, 'assistant', `The token is ${REDACTED}`],
        [3, 'user_prompt', 'et ensuite ?'],
      ]);
      // Neither part of the unfinished token is in the answer.
      expect(JSON.stringify(result)).not.toContain(SECRET.slice(0, 8));
      expect(JSON.stringify(result)).not.toContain(SECRET.slice(8, 16));
    });

    it('does the same when the turn was cut short after the second run', () => {
      const cancelled: EventBody = {
        type: 'turn.completed',
        payload: { turnId: 't-1', stopReason: 'cancelled', usage: null },
      };
      const result = fold(
        numbered([
          turnStart,
          delta('m-1', `The token is ${SECRET.slice(0, 8)}`),
          prompt('et ensuite ?'),
          delta('m-1', SECRET.slice(8, 16)),
          cancelled,
        ]),
        secrets(),
      );
      expect(result.entries.map((item) => item.text)).toEqual([
        `The token is ${REDACTED}`,
        'et ensuite ?',
      ]);
    });

    it('keeps the runs apart when the text still being written ends in no secret', () => {
      expect(
        output(
          [turnStart, delta('m-1', 'Avant. '), prompt('et ensuite ?'), delta('m-1', 'Après')],
          undefined,
          secrets(),
        ),
      ).toEqual([
        ['assistant', 'Avant. '],
        ['user_prompt', 'et ensuite ?'],
        ['assistant', 'Après'],
      ]);
      // The start of a secret that only the last run holds is hidden there, runs apart.
      expect(
        output(
          [
            turnStart,
            delta('m-1', 'Avant. '),
            prompt('et ensuite ?'),
            delta('m-1', `Token ${SECRET.slice(0, 12)}`),
          ],
          undefined,
          secrets(),
        ),
      ).toEqual([
        ['assistant', 'Avant. '],
        ['user_prompt', 'et ensuite ?'],
        ['assistant', `Token ${REDACTED}`],
      ]);
    });

    it('only doubts the end of the last run: earlier messages are complete', () => {
      expect(
        output(
          [turnStart, delta('m-1', head), delta('m-2', 'Suite '), delta('m-2', head)],
          undefined,
          secrets(),
        ),
      ).toEqual([
        ['assistant', head],
        ['assistant', `Suite The token is ${REDACTED}`],
      ]);
    });

    it('hides it too when another entry follows the text', () => {
      expect(
        output([turnStart, delta('m-1', head), prompt('et ensuite ?')], undefined, secrets()),
      ).toEqual([
        ['assistant', `The token is ${REDACTED}`],
        ['user_prompt', 'et ensuite ?'],
      ]);
    });
  });

  it('returns entries the response schema accepts', () => {
    const result = read(
      numbered([prompt('go'), delta('m-1', 'ok'), toolCall('c-1', 'Run'), asked('p-1', 'Allow?')]),
    );
    const response = { op: 'read_worker_output', worker, ...result, textOmitted: false };
    expect(OrchestratorToolResponseSchema.parse(response)).toEqual(response);
  });

  describe('runner stream redaction', () => {
    const turnStart: EventBody = { type: 'turn.started', payload: { turnId: 't-1' } };
    const error: EventBody = {
      type: 'agent.error',
      payload: { turnId: 't-1', message: 'Clone failed', code: 'clone_failed', fatal: false },
    };
    const conversation = [
      prompt('go'),
      turnStart,
      delta('m-1', 'Je lance.'),
      toolCall('c-1', 'npm test'),
      asked('p-1', 'Run `npm test`?'),
      error,
    ];

    it('leaves the text of the agent out, and says so', () => {
      expect(
        recentWorkerOutput(numbered(conversation), { redactor: secrets(), streamRedacted: false }),
      ).toEqual({
        entries: [
          { seq: 1, ts: TS, kind: 'user_prompt', text: 'go', truncated: false },
          { seq: 4, ts: TS, kind: 'tool', text: 'npm test', truncated: false },
          { seq: 5, ts: TS, kind: 'permission', text: 'Run `npm test`?', truncated: false },
          { seq: 6, ts: TS, kind: 'error', text: 'Clone failed', truncated: false },
        ],
        truncated: false,
        textOmitted: true,
      });
    });

    it('returns it with the guarantee', () => {
      const view = recentWorkerOutput(numbered(conversation), {
        redactor: secrets(),
        streamRedacted: true,
      });
      expect(view.entries.map((item) => item.kind)).toEqual([
        'user_prompt',
        'assistant',
        'tool',
        'permission',
        'error',
      ]);
      expect(view.textOmitted).toBe(false);
    });

    it('says nothing was left out when the agent wrote nothing', () => {
      const view = recentWorkerOutput(numbered([prompt('go'), toolCall('c-1', 'npm test')]), {
        redactor: secrets(),
        streamRedacted: false,
      });
      expect(view).toMatchObject({ truncated: false, textOmitted: false });
      expect(view.entries).toHaveLength(2);
      expect(
        recentWorkerOutput(numbered([delta('m-1', '')]), {
          redactor: secrets(),
          streamRedacted: false,
        }).textOmitted,
      ).toBe(false);
    });

    it('does not return a token the server forgot at a restart', () => {
      // The runner stored the token in two chunks, each of them redacted alone.
      const stored = numbered([
        turnStart,
        delta('m-1', `The token is ${SECRET.slice(0, 14)}`),
        delta('m-1', `${SECRET.slice(14)}, keep it.`),
        turnEnd,
      ]);
      // The server restarted: its registry no longer knows the token, which is still valid.
      const afterRestart = new SecretRedactor();
      const view = recentWorkerOutput(stored, { redactor: afterRestart, streamRedacted: false });
      expect(view).toEqual({ entries: [], truncated: false, textOmitted: true });
      // That is the reason for the rule: with the same events, the fold alone cannot help.
      const wrong = recentWorkerOutput(stored, { redactor: afterRestart, streamRedacted: true });
      expect(JSON.stringify(wrong)).toContain(SECRET);
    });

    it('returns the text a stream-redacting runner stored, also after a server restart', () => {
      // The worker's runner knows the token and writes the text through a stream.
      const runner = secrets();
      const stream = new SecretStream(runner);
      const chunks = [
        stream.push(`The token is ${SECRET.slice(0, 14)}`),
        stream.push(`${SECRET.slice(14)}, keep it.`),
        stream.end(),
      ].filter((text) => text !== '');
      const stored = numbered([turnStart, ...chunks.map((text) => delta('m-1', text)), turnEnd]);
      expect(JSON.stringify(stored)).not.toContain(SECRET.slice(0, 8));
      const view = recentWorkerOutput(stored, {
        redactor: new SecretRedactor(),
        streamRedacted: true,
      });
      expect(view.entries.map((item) => item.text)).toEqual([`The token is ${REDACTED}, keep it.`]);
      expect(view.textOmitted).toBe(false);
    });

    it('exports no token characters across tool events and synthetic IDs after a restart', () => {
      for (let at = 1; at < SECRET.length; at++) {
        const stream = new SecretStream(secrets());
        const before = stream.push(`The token is ${SECRET.slice(0, at)}`) + stream.pause();
        const after = stream.push(`${SECRET.slice(at)}, keep it.`) + stream.end();
        const view = recentWorkerOutput(
          numbered([
            turnStart,
            delta('m-1', before),
            toolCall('c-1', 'npm test'),
            delta('m-2', after),
            turnEnd,
          ]),
          { redactor: new SecretRedactor(), streamRedacted: true },
        );
        expect(
          view.entries.filter((item) => item.kind === 'assistant').map((item) => item.text),
        ).toEqual([`The token is ${REDACTED}`, `${REDACTED}, keep it.`]);
      }
    });

    it('asks for 12,000 characters when no size is given, and takes one', () => {
      const chunk = 'z'.repeat(5000);
      const bodies = [delta('m-1', chunk), delta('m-2', chunk), delta('m-3', chunk)];
      const options: WorkerOutputOptions = { redactor: NO_SECRETS, streamRedacted: true };
      const byDefault = recentWorkerOutput(numbered(bodies), options);
      expect(byDefault.entries.map((item) => item.text.length)).toEqual([2000, 5000, 5000]);
      const small = recentWorkerOutput(numbered(bodies), { ...options, maxChars: 10 });
      expect(small.entries.map((item) => item.text.length)).toEqual([10]);
    });
  });
});

const spawned = (workerSessionId: string, turnId: string | null = 't-1'): EventBody => ({
  type: 'worker.spawned',
  payload: {
    requestId: REQUEST,
    turnId,
    toolCallId: 'c-1',
    workerSessionId,
    title: TITLE,
    driver: 'claude-code',
    model: 'opus',
    effort: 'xhigh',
    approvalMode: 'auto',
    branch: 'orch/speed-trap/root',
  },
});

describe('worker.spawned', () => {
  it('parses unchanged, with explicit nulls', () => {
    const payload = spawned(WORKER).payload;
    expect(parseEventPayload('worker.spawned', payload)).toEqual(payload);
    const bare = {
      ...payload,
      turnId: null,
      toolCallId: null,
      model: null,
      effort: null,
      branch: null,
    };
    expect(parseEventPayload('worker.spawned', bare)).toEqual(bare);
  });

  it.each([
    ['a request id that is not a UUID', { requestId: 'tool-1' }],
    ['a worker that is not a session id', { workerSessionId: 'cctf-2-7' }],
    ['no title', { title: '' }],
    ['a title past the limit', { title: 't'.repeat(MAX_SESSION_TITLE_LENGTH + 1) }],
    ['an unknown driver', { driver: 'gemini' }],
    ['an unknown approval mode', { approvalMode: 'bypass' }],
    ['a missing branch field', { branch: undefined }],
    ['a missing model field', { model: undefined }],
    ['a missing tool call field', { toolCallId: undefined }],
  ])('rejects %s', (_name, change) => {
    expect(() =>
      parseEventPayload('worker.spawned', { ...spawned(WORKER).payload, ...change }),
    ).toThrow();
  });
});

describe('spawnGroups', () => {
  const ids = (bodies: EventBody[]): string[][] =>
    spawnGroups(numbered(bodies)).map((group) => group.workers.map((item) => item.workerSessionId));

  it('finds nothing in a log without spawned worker', () => {
    expect(spawnGroups([])).toEqual([]);
    expect(ids([prompt('go'), delta('m-1', 'ok'), turnEnd])).toEqual([]);
  });

  it('puts the workers of one run in one block, with what the event says of each', () => {
    const groups = spawnGroups(
      numbered([delta('m-1', 'go'), spawned(WORKER), spawned(OTHER_WORKER)]),
    );
    expect(groups).toEqual([
      {
        turnId: 't-1',
        seq: 2,
        ts: TS,
        workers: [
          {
            requestId: REQUEST,
            toolCallId: 'c-1',
            workerSessionId: WORKER,
            title: TITLE,
            driver: 'claude-code',
            model: 'opus',
            effort: 'xhigh',
            approvalMode: 'auto',
            branch: 'orch/speed-trap/root',
            seq: 2,
            ts: TS,
          },
          expect.objectContaining({ workerSessionId: OTHER_WORKER, seq: 3 }),
        ],
      },
    ]);
  });

  it('keeps one block across tool calls and permission requests', () => {
    expect(
      ids([
        toolCall('c-1', 'Create worker'),
        asked('p-1', 'Create a worker?'),
        answered('p-1'),
        spawned(WORKER),
        toolResult('c-1', 'completed'),
        toolCall('c-2', 'Create worker'),
        spawned(OTHER_WORKER),
        toolResult('c-2', 'completed'),
      ]),
    ).toEqual([[WORKER, OTHER_WORKER]]);
  });

  it('keeps one block across events the chat does not draw between them', () => {
    const usage: EventBody = {
      type: 'usage.updated',
      payload: { driver: 'claude-code', accountLabel: null, planLabel: null, meters: [] },
    };
    const plan: EventBody = {
      type: 'plan.updated',
      payload: { turnId: 't-1', planId: 'plan', entries: [], explanation: null },
    };
    expect(ids([spawned(WORKER), usage, plan, spawned(OTHER_WORKER)])).toEqual([
      [WORKER, OTHER_WORKER],
    ]);
  });

  it.each([
    ['the agent writes', delta('m-1', 'Et maintenant le second.')],
    [
      'the agent reasons',
      { type: 'reasoning.delta', payload: { turnId: 't-1', messageId: 'r-1', text: 'hm' } },
    ],
    ['a prompt arrives', prompt('encore un')],
    [
      'an error happens',
      { type: 'agent.error', payload: { turnId: 't-1', message: 'm', code: null, fatal: false } },
    ],
    ['the turn ends', turnEnd],
    ['a turn starts', { type: 'turn.started', payload: { turnId: 't-1' } }],
    ['the runner recovers', recovering(1)],
    ['the session is detached', { type: 'session.detached', payload: { reason: 'stop' } }],
  ] as [string, EventBody][])(
    'starts another block when %s between two workers',
    (_name, between) => {
      expect(ids([spawned(WORKER), between, spawned(OTHER_WORKER)])).toEqual([
        [WORKER],
        [OTHER_WORKER],
      ]);
    },
  );

  it('starts another block for another turn, also for workers created outside a turn', () => {
    expect(ids([spawned(WORKER, 't-1'), spawned(OTHER_WORKER, 't-2')])).toEqual([
      [WORKER],
      [OTHER_WORKER],
    ]);
    expect(ids([spawned(WORKER, null), spawned(OTHER_WORKER, null)])).toEqual([
      [WORKER, OTHER_WORKER],
    ]);
    expect(ids([spawned(WORKER, null), spawned(OTHER_WORKER, 't-1')])).toEqual([
      [WORKER],
      [OTHER_WORKER],
    ]);
  });
});

describe('spawnedWorkerStatus', () => {
  it('shows what the board card of the worker shows', () => {
    expect(spawnedWorkerStatus(session())).toEqual(BOARD_STATE_INFO.working);
    expect(spawnedWorkerStatus(session({ activity: 'needs_input' }))).toEqual({
      label: 'Needs your input',
      tone: 'attention',
      inProgress: false,
    });
    expect(spawnedWorkerStatus(session({ activity: 'idle' })).label).toBe('Idle');
    expect(spawnedWorkerStatus(session({ activity: 'starting' })).label).toBe('Starting');
    expect(spawnedWorkerStatus(session({ activity: 'failed' })).label).toBe('Failed');
    expect(spawnedWorkerStatus(session({ activity: 'stopped' })).label).toBe('Stopped');
  });

  it('shows the pull request when the worker itself has nothing more pressing', () => {
    const pullRequest = {
      number: 96,
      url: 'https://github.com/example/cctf-2/pull/96',
      state: 'open',
      checks: 'passing',
      review: 'required',
      mergeable: 'mergeable',
    };
    expect(spawnedWorkerStatus(session({ activity: 'idle', pullRequest })).label).toBe(
      'Awaiting review',
    );
    expect(spawnedWorkerStatus(session({ activity: 'working', pullRequest })).label).toBe(
      'Working',
    );
    expect(
      spawnedWorkerStatus(
        session({ activity: 'stopped', pullRequest: { ...pullRequest, state: 'merged' } }),
      ).label,
    ).toBe('Merged');
  });

  it('says when a worker left the board', () => {
    const neutral = { tone: 'neutral', inProgress: false };
    expect(spawnedWorkerStatus(session({ archivedAt: TS }))).toEqual({
      label: 'Archived',
      ...neutral,
    });
    expect(spawnedWorkerStatus(null)).toEqual({ label: 'Removed', ...neutral });
  });

  it('needs only three fields of the session', () => {
    expect(
      spawnedWorkerStatus({ archivedAt: null, activity: 'working', pullRequest: null }).label,
    ).toBe('Working');
  });
});

describe('the orchestrator home', () => {
  it('offers the four suggestions of the design by default', () => {
    expect(DEFAULT_ORCHESTRATOR_SUGGESTIONS.map((suggestion) => suggestion.label)).toEqual([
      'Review my changes',
      'Add tests',
      'Trace a request',
      'Simplify my code',
    ]);
    expect(DEFAULT_ORCHESTRATOR_SUGGESTIONS.length).toBeLessThanOrEqual(
      MAX_ORCHESTRATOR_SUGGESTIONS,
    );
    const ids = DEFAULT_ORCHESTRATOR_SUGGESTIONS.map((suggestion) => suggestion.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const suggestion of DEFAULT_ORCHESTRATOR_SUGGESTIONS) {
      expect(OrchestratorSuggestionSchema.parse(suggestion)).toEqual(suggestion);
    }
  });

  it.each([
    ['no id', { id: undefined }],
    ['an id with a space', { id: 'add tests' }],
    ['an id in capitals', { id: 'AddTests' }],
    ['an empty label', { label: ' ' }],
    ['a label past the limit', { label: 'l'.repeat(MAX_ORCHESTRATOR_SUGGESTION_LABEL_LENGTH + 1) }],
    ['an empty prompt', { prompt: '' }],
    ['a prompt past the limit', { prompt: 'p'.repeat(MAX_PROMPT_LENGTH + 1) }],
  ])('rejects a suggestion with %s', (_name, change) => {
    expect(
      OrchestratorSuggestionSchema.safeParse({ ...DEFAULT_ORCHESTRATOR_SUGGESTIONS[0], ...change })
        .success,
    ).toBe(false);
  });

  it('has no session before the first prompt, then the live one', () => {
    const empty = {
      projectId: PROJECT,
      session: null,
      suggestions: [...DEFAULT_ORCHESTRATOR_SUGGESTIONS],
    };
    expect(OrchestratorHomeSchema.parse(empty)).toEqual(empty);
    const live = { ...empty, session: session({ id: ORCHESTRATOR, role: 'orchestrator' }) };
    expect(OrchestratorHomeSchema.parse(live)).toEqual(live);
    expect(OrchestratorHomeSchema.parse({ ...empty, suggestions: [] }).suggestions).toEqual([]);
  });

  it.each([
    ['no project', { projectId: undefined }],
    ['no session field', { session: undefined }],
    ['no suggestions field', { suggestions: undefined }],
    [
      'more suggestions than fit',
      {
        suggestions: Array.from({ length: MAX_ORCHESTRATOR_SUGGESTIONS + 1 }, (_item, index) => ({
          id: `s${index}`,
          label: 'l',
          prompt: 'p',
        })),
      },
    ],
    ['a session that is not one', { session: { id: ORCHESTRATOR } }],
  ])('rejects a home with %s', (_name, change) => {
    const home = { projectId: PROJECT, session: null, suggestions: [], ...change };
    expect(OrchestratorHomeSchema.safeParse(home).success).toBe(false);
  });

  it('creates the session with the defaults of any session', () => {
    expect(EnsureOrchestratorRequestSchema.parse({})).toEqual({
      driver: 'fake',
      model: null,
      effort: null,
      approvalMode: DEFAULT_APPROVAL_MODE,
    });
    expect(
      EnsureOrchestratorRequestSchema.parse({
        driver: 'claude-code',
        model: ' opus ',
        effort: 'xhigh',
        approvalMode: 'auto',
      }),
    ).toEqual({ driver: 'claude-code', model: 'opus', effort: 'xhigh', approvalMode: 'auto' });
    expect(EnsureOrchestratorRequestSchema.parse({ model: null, effort: null })).toMatchObject({
      model: null,
      effort: null,
    });
  });

  it.each([
    ['an unknown driver', { driver: 'gemini' }],
    ['an empty model', { model: ' ' }],
    ['an unknown effort', { effort: 'max' }],
    ['an unknown approval mode', { approvalMode: 'bypass' }],
  ])('rejects a creation with %s', (_name, body) => {
    expect(EnsureOrchestratorRequestSchema.safeParse(body).success).toBe(false);
  });

  it('cannot choose a role, a project or a repository: such fields are dropped', () => {
    expect(
      EnsureOrchestratorRequestSchema.parse({
        role: 'worker',
        projectId: OTHER_WORKER,
        repoUrl: 'https://github.com/other/repo.git',
      }),
    ).toEqual({ driver: 'fake', model: null, effort: null, approvalMode: DEFAULT_APPROVAL_MODE });
  });
});
