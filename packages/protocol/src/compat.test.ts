import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  activeAutoFix,
  AgentSettingsApiErrorSchema,
  applyProjectSettingsPatch,
  DEFAULT_PROJECT_MERGE_SETTINGS,
  ArtifactPageSchema,
  ArtifactUploadErrorSchema,
  AUTOMATION_PROMPT_SOURCE_KINDS,
  AutomationApiErrorSchema,
  AutomationRunPageSchema,
  automationRunOutcome,
  AutomationSchema,
  BrowserApiErrorSchema,
  BrowserCommandSchema,
  BrowserFrameMetaSchema,
  browserState,
  BrowserViewerMessageSchema,
  CLOSED_BROWSER_STATE,
  CommandAcceptedSchema,
  CreateAutomationRequestSchema,
  CreateCueRequestSchema,
  CreateSessionRequestSchema,
  CueApiErrorSchema,
  CueListSchema,
  CueRunAcceptedSchema,
  decodeBrowserFrame,
  LEGACY_APPROVAL_MODE,
  DEFAULT_ORCHESTRATOR_SUGGESTIONS,
  deriveBoardPlacement,
  DriverInfoSchema,
  encodeBrowserFrame,
  EnsureOrchestratorRequestSchema,
  EnvironmentApiErrorSchema,
  EnvironmentVariableListSchema,
  foldSessionActivity,
  GitCredentialErrorSchema,
  GitCredentialRequestSchema,
  ImportEnvironmentRequestSchema,
  nextSessionStatus,
  NotificationSchema,
  ORCHESTRATOR_PROMPT_SOURCE_KINDS,
  OrchestratorHomeSchema,
  parseRunnerMessage,
  parseServerMessage,
  parseSessionEvent,
  planProgress,
  ProjectSchema,
  ProjectSettingsSchema,
  PROMPT_SOURCE_KINDS,
  PromptRequestSchema,
  PullRequestDetailSchema,
  PushMessageSchema,
  PutEnvironmentVariableRequestSchema,
  queuedPrompts,
  recentWorkerOutput,
  REDACTED,
  ReviewRunSchema,
  RunnerEnvironmentErrorSchema,
  RunnerEnvironmentRequestSchema,
  RunnerEnvironmentResponseSchema,
  runningScripts,
  runningTasks,
  SchedulePreviewRequestSchema,
  SchedulePreviewSchema,
  SecretRedactor,
  SESSION_AUTOMATION_OFF,
  SESSION_EVENT_TYPES,
  SESSION_STATUSES,
  SessionAutomationSchema,
  sessionActivityEntries,
  SessionDetailSchema,
  type SessionEvent,
  type SessionEventType,
  setupProgress,
  spawnGroups,
  toPushMessage,
  toRunnerScripts,
  toSessionPullRequest,
  UpdateProjectRequestSchema,
  UpdateSessionRequestSchema,
} from './index.js';

/**
 * Reads a fixture of `test/fixtures`.
 *
 * @param name - File name.
 * @returns The decoded JSON.
 */
function fixture(name: string): unknown {
  return JSON.parse(readFileSync(new URL(`../test/fixtures/${name}`, import.meta.url), 'utf8'));
}

const stored = fixture('stored-events-v1.json') as { logs: Record<string, unknown[]> };
const timeline = fixture('timeline-v1.json') as {
  logs: Record<string, unknown[]>;
  commands: unknown[];
  serverMessages: unknown[];
  runnerMessages: unknown[];
};
const composer = fixture('composer-events-v1.json') as { logs: Record<string, unknown[]> };
const gitReviews = fixture('git-reviews-v1.json') as {
  logs: Record<string, unknown[]>;
  commands: unknown[];
  bodies: Record<string, unknown>;
};
const legacy = fixture('legacy-wire-v1.json') as {
  runnerCommands: unknown[];
  hello: unknown;
  createSessionRequest: unknown;
  promptRequest: unknown;
  sessionDetail: unknown;
  drivers: unknown[];
};
const orchestratorBrowser = fixture('orchestrator-browser-v1.json') as {
  logs: Record<string, unknown[]>;
  commands: unknown[];
  runnerMessages: unknown[];
  serverMessages: unknown[];
  bodies: Record<string, unknown>;
  browserFrame: { meta: unknown; imageHex: string; frameHex: string };
};
const settingsArtifacts = fixture('settings-artifacts-v1.json') as {
  logs: Record<string, unknown[]>;
  commands: unknown[];
  bodies: Record<string, unknown>;
};

it('defaults the cancellation notice when parsing an older command receipt', () => {
  const commandId = '0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2e5f';
  expect(CommandAcceptedSchema.parse({ commandId })).toEqual({
    commandId,
    mayBeCancelledOnStop: true,
  });
});

/** How the server reads a worker whose runner redacts its text as a stream. */
const streamRedacted = { redactor: new SecretRedactor(), streamRedacted: true };

/** Event types of the git, pull request, review and notification additions. */
const GIT_REVIEW_EVENT_TYPES: readonly string[] = [
  'branch.created',
  'branch.pushed',
  'pull_request.requested',
  'pull_request.linked',
  'pull_request.failed',
  'review.submitted',
];

/** Event types of the orchestrator agent and live browser additions. */
const ORCHESTRATOR_BROWSER_EVENT_TYPES: readonly string[] = [
  'worker.spawned',
  'browser.opened',
  'browser.navigated',
  'browser.agent_browsing',
  'browser.closed',
];

/** Events added for runner recovery. */
const RECOVERY_EVENT_TYPES = ['session.recovering'];
const WORKER_UPDATE_EVENT_TYPES = ['worker.activity', 'worker.report'];
const PROMPT_QUEUE_EVENT_TYPES = ['prompt.edited', 'prompts.reordered'];

/** Event types of the Auto approval mode additions (the agent's refusals). */
const AUTO_APPROVAL_EVENT_TYPES = ['action.refused'];

/** Event types of the project settings, automations and artifacts additions. */
const SETTINGS_ARTIFACTS_EVENT_TYPES: readonly string[] = [
  'script.started',
  'script.finished',
  'artifact.created',
];

/** Event types of the restricted network egress addition. */
const EGRESS_EVENT_TYPES: readonly string[] = ['network.denied'];

describe('stored events written before the projects/board/composer additions', () => {
  const logs = Object.entries(stored.logs);

  it('cover every event type that existed then', () => {
    const types = new Set(
      logs.flatMap(([, events]) => events.map((e) => (e as SessionEvent).type)),
    );
    expect(types.size).toBe(19);
    for (const type of types) expect(SESSION_EVENT_TYPES).toContain(type);
  });

  it('still parse, and parsing adds no field (resends of them stay identical)', () => {
    for (const [, events] of logs) {
      for (const event of events) expect(parseSessionEvent(event)).toEqual(event);
    }
  });

  it('give the same session status and a sensible activity', () => {
    const parse = (name: string) => (stored.logs[name] ?? []).map((e) => parseSessionEvent(e));
    expect(foldSessionActivity(parse('fake-turn-with-permission-then-stop'))).toEqual({
      status: 'stopped',
      activity: 'stopped',
    });
    expect(foldSessionActivity(parse('clone-failed-then-crash'))).toEqual({
      status: 'crashed',
      activity: 'failed',
    });
    expect(foldSessionActivity(parse('provision-failed'))).toEqual({
      status: 'failed',
      activity: 'failed',
    });
  });

  it('match queued prompts to turns in order when turn.started has no commandId', () => {
    const events = (stored.logs['fake-turn-with-permission-then-stop'] ?? []).map((e) =>
      parseSessionEvent(e),
    );
    // After both user.message events, before the first turn.started.
    expect(queuedPrompts(events.slice(0, 6)).map((p) => p.text)).toEqual([
      'Add a health check',
      'Then run the tests',
    ]);
    // The first turn started: only the second prompt is queued.
    expect(queuedPrompts(events.slice(0, 7)).map((p) => p.text)).toEqual(['Then run the tests']);
    expect(queuedPrompts(events.slice(0, 17))).toEqual([]);
  });
});

describe('wire messages and bodies in their earlier shape', () => {
  it('parse stored runner commands, without the new optional fields', () => {
    for (const command of legacy.runnerCommands) {
      const parsed = parseServerMessage(JSON.stringify({ type: 'command', command }));
      expect(parsed).toEqual({ type: 'command', command });
    }
  });

  it('parse a hello without capabilities', () => {
    const hello = parseRunnerMessage(JSON.stringify(legacy.hello));
    expect(hello.type === 'hello' && hello.capabilities).toBeUndefined();
  });

  it('parse old request bodies with the documented defaults', () => {
    expect(CreateSessionRequestSchema.parse(legacy.createSessionRequest)).toEqual({
      name: 'Fix login bug',
      repoUrl: 'https://github.com/octocat/Hello-World.git',
      driver: 'fake',
      projectId: null,
      role: 'worker',
      title: null,
      parentSessionId: null,
      model: null,
      effort: null,
      approvalMode: LEGACY_APPROVAL_MODE,
    });
    expect(PromptRequestSchema.parse(legacy.promptRequest)).toEqual({
      text: 'Add a health check',
      attachmentIds: [],
    });
  });

  it('parse an older server response with the documented defaults', () => {
    const detail = SessionDetailSchema.parse(legacy.sessionDetail);
    expect(detail).toMatchObject({
      projectId: null,
      role: 'worker',
      title: null,
      branch: null,
      parentSessionId: null,
      pinnedAt: null,
      archivedAt: null,
      model: null,
      effort: null,
      approvalMode: LEGACY_APPROVAL_MODE,
      activity: 'idle',
      lastActivityAt: null,
      pullRequest: null,
    });
    for (const driver of legacy.drivers) {
      expect(DriverInfoSchema.parse(driver)).toMatchObject({ models: [], modelsSource: 'static' });
    }
  });
});

describe('logs written before the rich timeline, workspace and usage additions', () => {
  const logs = Object.values(stored.logs).map((events) => events.map((e) => parseSessionEvent(e)));

  it('fold to no running task', () => {
    for (const events of logs) expect(runningTasks(events)).toEqual([]);
  });

  it('keep tool calls and results without the new detail fields', () => {
    const tools = logs.flat().filter((e) => e.type === 'tool.call' || e.type === 'tool.result');
    expect(tools.length).toBeGreaterThan(0);
    for (const event of tools) {
      for (const key of ['command', 'description', 'paths', 'exitCode', 'files']) {
        expect(event.payload).not.toHaveProperty(key);
      }
    }
  });
});

describe('events and messages of the rich timeline, workspace and usage additions', () => {
  const events = Object.values(timeline.logs).flat();

  it('cover every event type they added', () => {
    const types = new Set(events.map((e) => (e as SessionEvent).type));
    for (const type of [
      'tool.updated',
      'plan.updated',
      'task.started',
      'task.updated',
      'task.ended',
      'files.changed',
      'usage.updated',
    ]) {
      expect(types).toContain(type);
    }
  });

  it('still parse, and parsing adds no field', () => {
    for (const event of events) expect(parseSessionEvent(event)).toEqual(event);
  });

  it('survive redaction of every value they hold as a known secret, still valid', () => {
    const redactor = new SecretRedactor();
    redactor.add('2026-12-18T19:00:00.000Z');
    redactor.add('osint_multi_speed-trap_qr');
    for (const event of events.map((e) => parseSessionEvent(e))) {
      const payload = redactor.redactEventPayload(event.type, event.payload);
      expect(parseSessionEvent({ ...event, payload })).toBeTruthy();
    }
  });

  it('fold to the expected plan and tasks', () => {
    const parsed = events.map((e) => parseSessionEvent(e));
    const plans = parsed.filter((e) => e.type === 'plan.updated');
    expect(plans.map((e) => planProgress(e.payload.entries))).toEqual([
      { done: 0, total: 2 },
      { done: 0, total: 0 },
    ]);
    const beforeEnd = parsed.slice(
      0,
      parsed.findIndex((e) => e.type === 'task.ended'),
    );
    expect(runningTasks(beforeEnd).map((t) => [t.taskId, t.summary])).toEqual([
      ['bg-1', '3 of 5 checks done'],
    ]);
    expect(runningTasks(parsed)).toEqual([]);
  });

  it('parse the stop command and the workspace messages unchanged', () => {
    for (const command of timeline.commands) {
      expect(parseServerMessage(JSON.stringify({ type: 'command', command }))).toEqual({
        type: 'command',
        command,
      });
    }
    for (const message of timeline.serverMessages) {
      expect(parseServerMessage(JSON.stringify(message))).toEqual(message);
    }
    for (const message of timeline.runnerMessages) {
      expect(parseRunnerMessage(JSON.stringify(message))).toEqual(message);
    }
  });
});

const ORCHESTRATOR_LIFECYCLE_EVENT_TYPES: readonly SessionEventType[] = ['session.restarted'];
const SANDBOX_IDLE_EVENT_TYPES: readonly SessionEventType[] = [
  'session.sleeping',
  'session.resume_result',
];
const HANDOFF_EVENT_TYPES: readonly SessionEventType[] = [
  'session.handoff',
  'session.transferred',
  'session.continued_from',
  'session.continued_in',
];

describe("today's events, commands and bodies, before the git, pull request, review and notification additions", () => {
  const logs = [
    ...Object.values(stored.logs),
    ...Object.values(timeline.logs),
    ...Object.values(composer.logs),
  ];
  const parsed = logs.map((events) => events.map((e) => parseSessionEvent(e)));

  it('still parse, and parsing adds no field (resends of them stay identical)', () => {
    expect(logs.flat().length).toBeGreaterThan(40);
    for (const event of logs.flat()) expect(parseSessionEvent(event)).toEqual(event);
  });

  it('cover every event type that existed, and none of the new ones', () => {
    const types = new Set(parsed.flat().map((event) => event.type));
    const added = [
      ...GIT_REVIEW_EVENT_TYPES,
      ...ORCHESTRATOR_BROWSER_EVENT_TYPES,
      ...SETTINGS_ARTIFACTS_EVENT_TYPES,
      ...EGRESS_EVENT_TYPES,
      ...ORCHESTRATOR_LIFECYCLE_EVENT_TYPES,
      ...RECOVERY_EVENT_TYPES,
      ...SANDBOX_IDLE_EVENT_TYPES,
      ...HANDOFF_EVENT_TYPES,
      ...WORKER_UPDATE_EVENT_TYPES,
      ...PROMPT_QUEUE_EVENT_TYPES,
      ...AUTO_APPROVAL_EVENT_TYPES,
    ];
    for (const type of added) expect(types).not.toContain(type);
    expect([...types].sort()).toEqual(
      SESSION_EVENT_TYPES.filter((type) => !added.includes(type)).sort(),
    );
  });

  it("have prompts without source: every one is the user's, and no automatic fix runs", () => {
    const prompts = parsed.flat().filter((event) => event.type === 'user.message');
    expect(prompts.length).toBeGreaterThan(0);
    for (const prompt of prompts) expect(prompt.payload).not.toHaveProperty('source');
    for (const events of parsed) {
      expect(activeAutoFix(events)).toBeNull();
      for (let end = 0; end <= events.length; end++) {
        expect(queuedPrompts(events.slice(0, end)).every((prompt) => prompt.source === null)).toBe(
          true,
        );
      }
    }
  });

  it('show no activity but the workspace', () => {
    const kinds = new Set(
      parsed.flatMap((events) => sessionActivityEntries(events).map((entry) => entry.kind)),
    );
    expect([...kinds]).toEqual(['workspace_created']);
  });

  it('parse stored commands unchanged: an attach without branch, a prompt without source', () => {
    const commands = [...legacy.runnerCommands, ...timeline.commands];
    for (const command of commands) {
      expect(parseServerMessage(JSON.stringify({ type: 'command', command }))).toEqual({
        type: 'command',
        command,
      });
      expect(command).not.toHaveProperty('branch');
      expect(command).not.toHaveProperty('source');
    }
  });

  it('give the session of an older server every automation off', () => {
    expect(SessionDetailSchema.parse(legacy.sessionDetail).automation).toEqual(
      SESSION_AUTOMATION_OFF,
    );
  });

  it('keep accepting the bodies of older clients', () => {
    expect(UpdateSessionRequestSchema.parse({ pinned: true })).toEqual({ pinned: true });
    expect(UpdateSessionRequestSchema.parse({ title: null, archived: false })).toEqual({
      title: null,
      archived: false,
    });
    expect(PromptRequestSchema.parse(legacy.promptRequest)).toEqual({
      text: 'Add a health check',
      attachmentIds: [],
    });
  });
});

describe('events, commands and bodies of the git, pull request, review and notification additions', () => {
  const events = Object.values(gitReviews.logs).flat();
  const worker = (gitReviews.logs['worker-branch-push-pull-request-and-fixes'] ?? []).map((e) =>
    parseSessionEvent(e),
  );
  const reviewer = (gitReviews.logs['reviewer-reviews-a-pull-request'] ?? []).map((e) =>
    parseSessionEvent(e),
  );

  it('cover every event type they added, and every prompt source that existed then', () => {
    const types = new Set(events.map((e) => (e as SessionEvent).type));
    for (const type of GIT_REVIEW_EVENT_TYPES) expect(types).toContain(type);
    const sources = [...worker, ...reviewer].flatMap((event) =>
      event.type === 'user.message' && event.payload.source !== undefined
        ? [event.payload.source.kind]
        : [],
    );
    const later: readonly string[] = [
      ...ORCHESTRATOR_PROMPT_SOURCE_KINDS,
      ...AUTOMATION_PROMPT_SOURCE_KINDS,
    ];
    expect([...new Set(sources)].sort()).toEqual(
      PROMPT_SOURCE_KINDS.filter((kind) => !later.includes(kind)).sort(),
    );
  });

  it('still parse, and parsing adds no field', () => {
    for (const event of events) expect(parseSessionEvent(event)).toEqual(event);
  });

  it('survive redaction of values they hold as known secrets, still valid', () => {
    const redactor = new SecretRedactor();
    for (const value of [
      'osint_multi_speed-trap_qr',
      'orch/speed-trap/root',
      'review_comments',
      '065ae1e0b01f91b314f59955a4e4d4e80d8edf22',
      '5d1e6a1d-0000-4000-8000-000000000009',
      '2026-12-10T19:55:00.000Z',
      'changes_requested',
    ]) {
      redactor.add(value);
    }
    for (const event of [...worker, ...reviewer]) {
      const payload = redactor.redactEventPayload(event.type, event.payload);
      expect(parseSessionEvent({ ...event, payload })).toBeTruthy();
    }
    const submitted = reviewer.find((event) => event.type === 'review.submitted');
    const redacted =
      submitted?.type === 'review.submitted'
        ? redactor.redactEventPayload('review.submitted', submitted.payload)
        : null;
    // Both comments are on paths that hold a registered value: they are left out.
    expect(redacted).toMatchObject({ verdict: 'changes_requested', comments: [] });
  });

  it('keep the session status and activity projections as before', () => {
    expect(foldSessionActivity(worker)).toEqual({ status: 'ready', activity: 'idle' });
    expect(foldSessionActivity(reviewer)).toEqual({ status: 'ready', activity: 'idle' });
  });

  it('fold to the expected automatic fix and prompt queue', () => {
    expect(activeAutoFix(worker.slice(0, 10))).toBeNull();
    expect(activeAutoFix(worker.slice(0, 11))).toMatchObject({
      source: { kind: 'ci_failure', attempt: 1 },
      turnId: null,
    });
    expect(activeAutoFix(worker.slice(0, 13))).toMatchObject({
      source: { kind: 'ci_failure' },
      turnId: 't-2',
    });
    expect(activeAutoFix(worker.slice(0, 14))).toBeNull();
    expect(activeAutoFix(worker)).toMatchObject({
      source: { kind: 'review_comments', commentCount: 2 },
      turnId: null,
    });
    expect(queuedPrompts(worker).map((prompt) => prompt.source?.kind)).toEqual([
      'review_comments',
      'merge_conflict',
    ]);
    expect(activeAutoFix(reviewer)).toBeNull();
  });

  it('fold to the expected activity', () => {
    expect(sessionActivityEntries(worker).map((entry) => [entry.verb, entry.detail])).toEqual([
      ['Resolving conflicts', 'main'],
      ['Addressing review', '2 comments'],
      ['Committed', 'fix(osint_multi_speed-trap_qr): build the image with the pinned base'],
      ['Fixing CI failures', 'build'],
      ['Opened PR #95', null],
      ['Committed', 'feat(osint_multi_speed-trap_qr): add Speed Trap motion-blur challenge'],
      ['Created branch', 'orch/speed-trap/root'],
      ['Created workspace', null],
    ]);
    expect(sessionActivityEntries(reviewer).map((entry) => [entry.verb, entry.detail])).toEqual([
      ['Requested changes', '2 comments'],
      ['Reviewing PR #95', null],
    ]);
  });

  it('parse the commands unchanged', () => {
    expect(gitReviews.commands).toHaveLength(4);
    for (const command of gitReviews.commands) {
      expect(parseServerMessage(JSON.stringify({ type: 'command', command }))).toEqual({
        type: 'command',
        command,
      });
    }
  });

  it('parse the bodies unchanged', () => {
    const { bodies } = gitReviews;
    expect(GitCredentialRequestSchema.parse(bodies.gitCredentialRequest)).toEqual(
      bodies.gitCredentialRequest,
    );
    expect(GitCredentialErrorSchema.parse(bodies.gitCredentialError)).toEqual(
      bodies.gitCredentialError,
    );
    expect(UpdateSessionRequestSchema.parse(bodies.updateSessionRequest)).toEqual(
      bodies.updateSessionRequest,
    );
    expect(SessionAutomationSchema.parse(bodies.sessionAutomation)).toEqual(
      bodies.sessionAutomation,
    );
    expect(PullRequestDetailSchema.parse(bodies.pullRequestDetail)).toEqual(
      bodies.pullRequestDetail,
    );
    expect(ReviewRunSchema.parse(bodies.reviewRun)).toEqual(bodies.reviewRun);
    expect(NotificationSchema.parse(bodies.notification)).toEqual(bodies.notification);
    expect(PushMessageSchema.parse(bodies.pushMessage)).toEqual(bodies.pushMessage);
    expect(toPushMessage(NotificationSchema.parse(bodies.notification), 1)).toEqual(
      bodies.pushMessage,
    );
  });

  it('place the pull request on the board of the first protocol change', () => {
    const pullRequest = toSessionPullRequest(
      PullRequestDetailSchema.parse(gitReviews.bodies.pullRequestDetail),
    );
    expect(pullRequest).toEqual({
      number: 95,
      url: 'https://github.com/example/cctf-2/pull/95',
      state: 'open',
      checks: 'pending',
      review: 'changes_requested',
      mergeable: 'unknown',
      autoFixInProgress: true,
    });
    expect(
      deriveBoardPlacement({ role: 'worker', archived: false, activity: 'idle', pullRequest }),
    ).toEqual({ stage: 'in_review', state: 'fixing_review' });
  });
});

describe("today's events, commands and bodies, before the orchestrator agent and live browser additions", () => {
  const logs = [
    ...Object.values(stored.logs),
    ...Object.values(timeline.logs),
    ...Object.values(composer.logs),
    ...Object.values(gitReviews.logs),
  ];
  const parsed = logs.map((events) => events.map((e) => parseSessionEvent(e)));

  it('still parse, and parsing adds no field (resends of them stay identical)', () => {
    expect(logs.flat().length).toBeGreaterThan(70);
    for (const event of logs.flat()) expect(parseSessionEvent(event)).toEqual(event);
  });

  it('cover every event type that existed, and none of the new ones', () => {
    const types = new Set(parsed.flat().map((event) => event.type));
    const added = [
      ...ORCHESTRATOR_BROWSER_EVENT_TYPES,
      ...SETTINGS_ARTIFACTS_EVENT_TYPES,
      ...EGRESS_EVENT_TYPES,
      ...ORCHESTRATOR_LIFECYCLE_EVENT_TYPES,
      ...RECOVERY_EVENT_TYPES,
      ...SANDBOX_IDLE_EVENT_TYPES,
      ...HANDOFF_EVENT_TYPES,
      ...WORKER_UPDATE_EVENT_TYPES,
      ...PROMPT_QUEUE_EVENT_TYPES,
      ...AUTO_APPROVAL_EVENT_TYPES,
    ];
    for (const type of added) expect(types).not.toContain(type);
    expect([...types].sort()).toEqual(
      SESSION_EVENT_TYPES.filter((type) => !added.includes(type)).sort(),
    );
  });

  it('fold to no spawned worker and to a session without browser', () => {
    for (const events of parsed) {
      expect(spawnGroups(events)).toEqual([]);
      for (let end = 0; end <= events.length; end++) {
        expect(browserState(events.slice(0, end))).toEqual(CLOSED_BROWSER_STATE);
      }
    }
  });

  it('have no prompt of an orchestrator, and none about a waiting worker', () => {
    const later: readonly string[] = ORCHESTRATOR_PROMPT_SOURCE_KINDS;
    const prompts = parsed.flat().filter((event) => event.type === 'user.message');
    expect(prompts.length).toBeGreaterThan(5);
    for (const prompt of prompts) {
      expect(later).not.toContain(prompt.payload.source?.kind);
    }
  });

  it('give the same output for an orchestrator to read as before a source could be its own', () => {
    const worker = (gitReviews.logs['worker-branch-push-pull-request-and-fixes'] ?? []).map((e) =>
      parseSessionEvent(e),
    );
    const kinds = new Set(
      recentWorkerOutput(worker, streamRedacted).entries.map((entry) => entry.kind),
    );
    expect(kinds).not.toContain('orchestrator_prompt');
    expect(kinds).toContain('automatic_prompt');
  });

  it('parse stored commands unchanged: an attach without role', () => {
    const commands = [...legacy.runnerCommands, ...timeline.commands, ...gitReviews.commands];
    expect(commands.length).toBeGreaterThan(8);
    for (const command of commands) {
      expect(parseServerMessage(JSON.stringify({ type: 'command', command }))).toEqual({
        type: 'command',
        command,
      });
      expect(command).not.toHaveProperty('role');
    }
  });

  it('parse the messages of a runner and a server that know none of the additions', () => {
    expect(parseRunnerMessage(JSON.stringify(legacy.hello))).toEqual(legacy.hello);
    for (const message of timeline.serverMessages) {
      expect(parseServerMessage(JSON.stringify(message))).toEqual(message);
    }
    for (const message of timeline.runnerMessages) {
      expect(parseRunnerMessage(JSON.stringify(message))).toEqual(message);
    }
  });
});

describe('events, messages and bodies of the orchestrator agent and live browser additions', () => {
  const log = (name: string): SessionEvent[] =>
    (orchestratorBrowser.logs[name] ?? []).map((e) => parseSessionEvent(e));
  const events = Object.values(orchestratorBrowser.logs).flat();
  const orchestrator = log('orchestrator-spawns-two-workers-and-hears-that-they-wait');
  const worker = log('worker-is-created-and-messaged-by-the-orchestrator');
  const browsing = log('worker-browses-then-the-user-navigates');
  const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex');
  const WORKER_1 = '0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2e71';
  const WORKER_2 = '0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2e72';

  it('cover every event type they added, and both new prompt sources', () => {
    expect(orchestrator.length + worker.length + browsing.length).toBe(events.length);
    const types = new Set(events.map((e) => (e as SessionEvent).type));
    for (const type of ORCHESTRATOR_BROWSER_EVENT_TYPES) expect(types).toContain(type);
    const sources = [...orchestrator, ...worker].flatMap((event) =>
      event.type === 'user.message' && event.payload.source !== undefined
        ? [event.payload.source.kind]
        : [],
    );
    expect([...new Set(sources)].sort()).toEqual(['orchestrator', 'worker_waiting']);
  });

  it('still parse, and parsing adds no field', () => {
    for (const event of events) expect(parseSessionEvent(event)).toEqual(event);
  });

  it('never change the session status', () => {
    for (const type of ORCHESTRATOR_BROWSER_EVENT_TYPES) {
      for (const status of SESSION_STATUSES) {
        expect(nextSessionStatus(status, type as SessionEventType)).toBe(status);
      }
    }
    for (const events of [orchestrator, worker, browsing]) {
      expect(foldSessionActivity(events)).toEqual({ status: 'ready', activity: 'idle' });
    }
  });

  it('survive redaction of values they hold as known secrets, still valid', () => {
    const redactor = new SecretRedactor();
    for (const value of [
      'localhost:8080',
      'orch/speed-trap/root',
      'OSINT multi',
      'Scoreboard',
      'claude-code',
      'needs_input',
      'orchestrator',
      WORKER_1,
      '2026-12-12T09:01:07.000Z',
    ]) {
      redactor.add(value);
    }
    for (const event of [...orchestrator, ...worker, ...browsing]) {
      const payload = redactor.redactEventPayload(event.type, event.payload);
      expect(parseSessionEvent({ ...event, payload })).toBeTruthy();
    }
    const spawned = orchestrator.find((event) => event.type === 'worker.spawned');
    expect(
      spawned?.type === 'worker.spawned'
        ? redactor.redactEventPayload('worker.spawned', spawned.payload)
        : null,
    ).toMatchObject({
      workerSessionId: WORKER_1,
      title: `${REDACTED} : radar et plaque floutée (speed-trap)`,
      driver: 'claude-code',
      branch: REDACTED,
    });
    const navigated = browsing.find((event) => event.type === 'browser.navigated');
    expect(
      navigated?.type === 'browser.navigated'
        ? redactor.redactEventPayload('browser.navigated', navigated.payload)
        : null,
    ).toMatchObject({ url: `http://${REDACTED}/challenges/speed-trap`, source: 'agent' });
    const waiting = orchestrator.find(
      (event) => event.type === 'user.message' && event.payload.source !== undefined,
    );
    expect(
      waiting?.type === 'user.message'
        ? redactor.redactEventPayload('user.message', waiting.payload).source
        : null,
    ).toMatchObject({ kind: 'worker_waiting', sessionId: WORKER_1, reason: 'needs_input' });
  });

  it('fold to one block of two spawned workers', () => {
    const groups = spawnGroups(orchestrator);
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({ turnId: 't-1', seq: 8 });
    expect(
      groups[0]?.workers.map((spawned) => [spawned.workerSessionId, spawned.approvalMode]),
    ).toEqual([
      [WORKER_1, 'auto'],
      [WORKER_2, 'approve_for_me'],
    ]);
    expect(spawnGroups(worker)).toEqual([]);
  });

  it('queue the notice about a waiting worker like any prompt, with its source', () => {
    expect(queuedPrompts(orchestrator).map((prompt) => prompt.source)).toEqual([
      {
        kind: 'worker_waiting',
        sessionId: WORKER_2,
        title: "OSINT easy : footing de l'elfe en GPX (elf-run)",
        reason: 'idle',
        notificationId: null,
      },
    ]);
    expect(activeAutoFix(orchestrator)).toBeNull();
    expect(activeAutoFix(worker)).toBeNull();
  });

  it('give the orchestrator the worker output the read tool answered', () => {
    const answer = orchestratorBrowser.serverMessages
      .map((message) => parseServerMessage(JSON.stringify(message)))
      .flatMap((message) =>
        message.type === 'orchestrator.response' &&
        message.result.status === 'ok' &&
        message.result.response.op === 'read_worker_output'
          ? [message.result.response]
          : [],
      );
    expect(answer).toHaveLength(1);
    // The tool read while the worker's permission request (seq 9) still waited.
    expect(recentWorkerOutput(worker.slice(0, 9), streamRedacted)).toEqual({
      entries: answer[0]?.entries,
      truncated: false,
      textOmitted: false,
    });
    expect(answer[0]).toMatchObject({ truncated: false, textOmitted: false });
    expect(recentWorkerOutput(worker, streamRedacted).entries.map((entry) => entry.kind)).toEqual([
      'orchestrator_prompt',
      'assistant',
      'tool',
      'assistant',
      'orchestrator_prompt',
      'assistant',
    ]);
  });

  it('show no activity row for what an orchestrator says', () => {
    expect(sessionActivityEntries(worker).map((entry) => entry.kind)).toEqual([
      'branch_created',
      'workspace_created',
    ]);
    expect(sessionActivityEntries(orchestrator).map((entry) => entry.kind)).toEqual([
      'workspace_created',
    ]);
  });

  it('fold to the expected browser state', () => {
    const page = 'http://localhost:8080/challenges/speed-trap';
    expect(browserState(browsing.slice(0, 5))).toEqual(CLOSED_BROWSER_STATE);
    expect(browserState(browsing.slice(0, 8))).toEqual({
      open: true,
      url: page,
      title: 'cctf-2 · Challenges',
      canGoBack: false,
      canGoForward: false,
      agentBrowsing: true,
      viewport: { width: 1280, height: 800 },
      seq: 8,
    });
    expect(browserState(browsing.slice(0, 13))).toMatchObject({
      url: `${page}/2`,
      canGoBack: true,
      agentBrowsing: false,
      seq: 13,
    });
    expect(browserState(browsing.slice(0, 15))).toMatchObject({
      open: true,
      url: 'http://localhost:8080/scoreboard',
      title: 'Scoreboard',
      agentBrowsing: false,
    });
    expect(browserState(browsing)).toEqual({ ...CLOSED_BROWSER_STATE, seq: 16 });
  });

  it('parse the commands unchanged', () => {
    expect(orchestratorBrowser.commands).toHaveLength(3);
    for (const command of orchestratorBrowser.commands) {
      expect(parseServerMessage(JSON.stringify({ type: 'command', command }))).toEqual({
        type: 'command',
        command,
      });
    }
    expect(orchestratorBrowser.commands[0]).toMatchObject({
      kind: 'session.attach',
      role: 'orchestrator',
    });
  });

  it('parse the runner and server messages unchanged', () => {
    expect(orchestratorBrowser.runnerMessages).toHaveLength(8);
    for (const message of orchestratorBrowser.runnerMessages) {
      expect(parseRunnerMessage(JSON.stringify(message))).toEqual(message);
    }
    expect(orchestratorBrowser.serverMessages).toHaveLength(12);
    for (const message of orchestratorBrowser.serverMessages) {
      expect(parseServerMessage(JSON.stringify(message))).toEqual(message);
    }
  });

  it('parse the bodies unchanged', () => {
    const { bodies } = orchestratorBrowser;
    expect(OrchestratorHomeSchema.parse(bodies.orchestratorHomeEmpty)).toEqual(
      bodies.orchestratorHomeEmpty,
    );
    expect(OrchestratorHomeSchema.parse(bodies.orchestratorHome)).toEqual(bodies.orchestratorHome);
    expect(OrchestratorHomeSchema.parse(bodies.orchestratorHomeEmpty).suggestions).toEqual(
      DEFAULT_ORCHESTRATOR_SUGGESTIONS,
    );
    expect(EnsureOrchestratorRequestSchema.parse(bodies.ensureOrchestratorRequest)).toEqual(
      bodies.ensureOrchestratorRequest,
    );
    expect(BrowserCommandSchema.parse(bodies.browserCommand)).toEqual(bodies.browserCommand);
    expect(BrowserApiErrorSchema.parse(bodies.browserApiError)).toEqual(bodies.browserApiError);
    expect(BrowserViewerMessageSchema.parse(bodies.browserViewerReady)).toEqual(
      bodies.browserViewerReady,
    );
    expect(BrowserViewerMessageSchema.parse(bodies.browserViewerError)).toEqual(
      bodies.browserViewerError,
    );
  });

  it('read and write the binary browser frame byte for byte', () => {
    const { meta, imageHex, frameHex } = orchestratorBrowser.browserFrame;
    const decoded = decodeBrowserFrame(Buffer.from(frameHex, 'hex'));
    expect(decoded.meta).toEqual(meta);
    expect(hex(decoded.image)).toBe(imageHex);
    expect(hex(encodeBrowserFrame(BrowserFrameMetaSchema.parse(meta), decoded.image))).toBe(
      frameHex,
    );
    // Kind 1, version 1, then the length of the metadata on two bytes.
    expect(frameHex.slice(0, 8)).toBe('01010121');
  });
});

describe("today's events, commands and bodies, before the project settings, automations and artifacts additions", () => {
  const logs = [
    ...Object.values(stored.logs),
    ...Object.values(timeline.logs),
    ...Object.values(composer.logs),
    ...Object.values(gitReviews.logs),
    ...Object.values(orchestratorBrowser.logs),
  ];
  const parsed = logs.map((events) => events.map((e) => parseSessionEvent(e)));

  it('still parse, and parsing adds no field (resends of them stay identical)', () => {
    expect(logs.flat().length).toBeGreaterThan(120);
    for (const event of logs.flat()) expect(parseSessionEvent(event)).toEqual(event);
  });

  it('cover every event type that existed, and none of the new ones', () => {
    const types = new Set(parsed.flat().map((event) => event.type));
    const added = [
      ...SETTINGS_ARTIFACTS_EVENT_TYPES,
      ...EGRESS_EVENT_TYPES,
      ...ORCHESTRATOR_LIFECYCLE_EVENT_TYPES,
      ...RECOVERY_EVENT_TYPES,
      ...SANDBOX_IDLE_EVENT_TYPES,
      ...HANDOFF_EVENT_TYPES,
      ...WORKER_UPDATE_EVENT_TYPES,
      ...PROMPT_QUEUE_EVENT_TYPES,
      ...AUTO_APPROVAL_EVENT_TYPES,
    ];
    for (const type of added) expect(types).not.toContain(type);
    expect([...types].sort()).toEqual(
      SESSION_EVENT_TYPES.filter((type) => !added.includes(type)).sort(),
    );
  });

  it('fold to sessions without setup, scripts or scheduled prompts', () => {
    for (const events of parsed) {
      expect(setupProgress(events)).toEqual({ state: 'none', stepIndex: null, stepCount: null });
      expect(runningScripts(events)).toEqual([]);
      for (const event of events) {
        if (event.type === 'user.message')
          expect(event.payload.source?.kind).not.toBe('automation');
      }
    }
  });

  it('parse stored commands unchanged: an attach without scripts', () => {
    const commands = [
      ...legacy.runnerCommands,
      ...timeline.commands,
      ...gitReviews.commands,
      ...orchestratorBrowser.commands,
    ];
    for (const command of commands) {
      expect(parseServerMessage(JSON.stringify({ type: 'command', command }))).toEqual({
        type: 'command',
        command,
      });
      expect(command).not.toHaveProperty('scripts');
    }
  });
});

/**
 * A stored project body as it parses since the egress addition.
 *
 * @param project - The project body, stored before the addition.
 * @returns The same body with the default egress settings.
 */
function withDefaultEgress(project: { settings: object }): unknown {
  return { ...project, settings: { ...project.settings, egress: { allowedHosts: [] } } };
}

describe('events, commands and bodies of the project settings, automations and artifacts additions', () => {
  const log = (name: string): SessionEvent[] =>
    (settingsArtifacts.logs[name] ?? []).map((e) => parseSessionEvent(e));
  const events = Object.values(settingsArtifacts.logs).flat();
  const worker = log('automation-run-with-setup-artifact-cue-and-cleanup');
  const failed = log('setup-times-out-and-the-agent-never-starts');
  const { bodies } = settingsArtifacts;
  const PROMPT = '0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2ea2';

  it('cover every event type they added, and the automation prompt source', () => {
    expect(worker.length + failed.length).toBe(events.length);
    const types = new Set(events.map((e) => (e as SessionEvent).type));
    for (const type of SETTINGS_ARTIFACTS_EVENT_TYPES) expect(types).toContain(type);
    const sources = worker.flatMap((event) =>
      event.type === 'user.message' && event.payload.source !== undefined
        ? [event.payload.source.kind]
        : [],
    );
    expect(sources).toEqual([...AUTOMATION_PROMPT_SOURCE_KINDS]);
  });

  it('still parse, and parsing adds no field', () => {
    for (const event of events) expect(parseSessionEvent(event)).toEqual(event);
  });

  it('never change the session status; a failed setup leaves it provisioning, failed', () => {
    for (const type of SETTINGS_ARTIFACTS_EVENT_TYPES) {
      for (const status of SESSION_STATUSES) {
        expect(nextSessionStatus(status, type as SessionEventType)).toBe(status);
      }
    }
    expect(foldSessionActivity(worker)).toEqual({ status: 'stopped', activity: 'stopped' });
    expect(foldSessionActivity(failed)).toEqual({ status: 'provisioning', activity: 'failed' });
  });

  it('fold the setup, the scripts and the run', () => {
    expect(setupProgress(worker)).toEqual({ state: 'succeeded', stepIndex: 1, stepCount: 2 });
    expect(setupProgress(failed)).toEqual({ state: 'failed', stepIndex: 0, stepCount: 1 });
    expect(runningScripts(worker.slice(0, 15)).map((run) => run.title)).toEqual(['Run checks']);
    expect(runningScripts(worker.slice(0, 17)).map((run) => run.origin.kind)).toEqual(['cleanup']);
    expect(runningScripts(worker)).toEqual([]);
    expect(automationRunOutcome(worker.slice(0, 13), PROMPT)).toEqual({ status: 'running' });
    expect(automationRunOutcome(worker, PROMPT)).toEqual({ status: 'succeeded' });
    expect(queuedPrompts(worker.slice(0, 10)).map((prompt) => prompt.source?.kind)).toEqual([
      'automation',
    ]);
  });

  it('survive redaction of values they hold as known secrets, still valid', () => {
    const redactor = new SecretRedactor();
    for (const value of [
      'pnpm install',
      'gzctf.py check',
      'triage.md',
      'text/markdown',
      'Nightly triage',
      'automation',
      'succeeded',
      'interrupted',
      '9f2c4e1b7a6d5c3b2a19f8e7d6c5b4a39281706f5e4d3c2b1a09f8e7d6c5b4a3',
    ]) {
      redactor.add(value);
    }
    for (const event of [...worker, ...failed]) {
      const payload = redactor.redactEventPayload(event.type, event.payload);
      expect(parseSessionEvent({ ...event, payload })).toBeTruthy();
    }
    const artifact = worker.find((event) => event.type === 'artifact.created');
    expect(
      artifact?.type === 'artifact.created'
        ? redactor.redactEventPayload('artifact.created', artifact.payload).artifact
        : null,
    ).toMatchObject({ name: REDACTED, mediaType: 'application/octet-stream', size: 1834 });
    const started = worker.find((event) => event.type === 'script.started');
    expect(
      started?.type === 'script.started'
        ? redactor.redactEventPayload('script.started', started.payload)
        : null,
    ).toMatchObject({
      origin: { kind: 'setup', stepIndex: 0, stepCount: 2 },
      command: `${REDACTED} --frozen-lockfile`,
    });
  });

  it('parse the commands unchanged', () => {
    expect(settingsArtifacts.commands).toHaveLength(4);
    for (const command of settingsArtifacts.commands) {
      expect(parseServerMessage(JSON.stringify({ type: 'command', command }))).toEqual({
        type: 'command',
        command,
      });
    }
  });

  it('give the attach the scripts the project settings describe', () => {
    const project = ProjectSchema.parse(bodies.project);
    expect(settingsArtifacts.commands[0]).toMatchObject({
      kind: 'session.attach',
      scripts: toRunnerScripts(project.settings.scripts),
    });
  });

  it('parse the bodies unchanged, but for the defaults of later fields', () => {
    const project = ProjectSchema.parse(bodies.project);
    const {
      sandboxImage,
      sandboxIdleStopMinutes,
      shareOrchestratorSandbox,
      mcpServers,
      merges,
      ...settings
    } = project.settings;
    expect(merges).toEqual(DEFAULT_PROJECT_MERGE_SETTINGS);
    expect(shareOrchestratorSandbox).toBe(false);
    expect(sandboxIdleStopMinutes).toBeNull();
    expect(sandboxImage).toBeNull();
    expect(mcpServers).toEqual([]);
    expect({ ...project, settings }).toEqual(
      withDefaultEgress(bodies.project as { settings: object }),
    );

    const same: [string, { parse: (value: unknown) => unknown }][] = [
      ['updateProjectRequest', UpdateProjectRequestSchema],
      ['agentSettingsApiError', AgentSettingsApiErrorSchema],
      ['environmentList', EnvironmentVariableListSchema],
      ['putEnvironmentVariableRequest', PutEnvironmentVariableRequestSchema],
      ['importEnvironmentRequest', ImportEnvironmentRequestSchema],
      ['environmentApiError', EnvironmentApiErrorSchema],
      ['runnerEnvironmentRequest', RunnerEnvironmentRequestSchema],
      ['runnerEnvironmentResponse', RunnerEnvironmentResponseSchema],
      ['runnerEnvironmentError', RunnerEnvironmentErrorSchema],
      ['cueList', CueListSchema],
      ['createCueRequest', CreateCueRequestSchema],
      ['cueRunAccepted', CueRunAcceptedSchema],
      ['cueApiError', CueApiErrorSchema],
      ['automation', AutomationSchema],
      ['createAutomationRequest', CreateAutomationRequestSchema],
      ['automationRunPage', AutomationRunPageSchema],
      ['schedulePreviewRequest', SchedulePreviewRequestSchema],
      ['schedulePreview', SchedulePreviewSchema],
      ['automationApiError', AutomationApiErrorSchema],
      ['artifactPage', ArtifactPageSchema],
      ['artifactUploadError', ArtifactUploadErrorSchema],
    ];
    expect(['project', ...same.map(([name]) => name)].sort()).toEqual(Object.keys(bodies).sort());
    // Later fields parse to their defaults: the project's settings above, and
    // the event of an automation without an event trigger and of a run no
    // event started (`event: null`).
    const automation = bodies.automation as { lastRun: object };
    const page = bodies.automationRunPage as { runs: object[] };
    const later: Record<string, unknown> = {
      automation: { ...automation, event: null, lastRun: { ...automation.lastRun, event: null } },
      automationRunPage: { ...page, runs: page.runs.map((run) => ({ ...run, event: null })) },
    };
    for (const [name, schema] of same) {
      expect(schema.parse(bodies[name]), name).toEqual(later[name] ?? bodies[name]);
    }
  });

  it('apply the settings change to the stored settings', () => {
    const project = ProjectSchema.parse(bodies.project);
    const request = UpdateProjectRequestSchema.parse(bodies.updateProjectRequest);
    const after = applyProjectSettingsPatch(project.settings, request.settings ?? {});
    expect(ProjectSettingsSchema.parse(after)).toEqual(after);
    expect(after.workerAutomation.autoReview).toBe(true);
    expect(after.scripts.setup).toEqual(project.settings.scripts.setup);
  });
});

it('preserves prompt author IDs through command parsing, event parsing, and redaction', () => {
  const authorId = 'c0d0a11d-fa51-4300-8bd1-cde56f388feb';
  const sessionId = 'c0d0a11d-fa51-4300-8bd1-cde56f388fea';
  const commandId = 'c0d0a11d-fa51-4300-8bd1-cde56f388fec';
  const text = 'sample secret text';
  const command = { kind: 'session.prompt', commandId, sessionId, text };
  expect(
    parseServerMessage(JSON.stringify({ type: 'command', command: { ...command, authorId } })),
  ).toEqual({
    type: 'command',
    command: { ...command, authorId },
  });
  expect(parseServerMessage(JSON.stringify({ type: 'command', command }))).toEqual({
    type: 'command',
    command,
  });
  const event = { seq: 1, ts: '2026-12-18T19:00:00.000Z', type: 'user.message' };
  const payload = { commandId, text };
  expect(parseSessionEvent({ ...event, payload })).toEqual({ ...event, payload });
  const redactor = new SecretRedactor();
  redactor.add(authorId);
  redactor.add(text);
  expect(
    parseSessionEvent({
      ...event,
      payload: redactor.redactEventPayload('user.message', { ...payload, authorId }),
    }),
  ).toEqual({ ...event, payload: { commandId, authorId, text: REDACTED } });
});
