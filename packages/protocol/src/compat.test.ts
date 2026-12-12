import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  activeAutoFix,
  CreateSessionRequestSchema,
  DEFAULT_APPROVAL_MODE,
  deriveBoardPlacement,
  DriverInfoSchema,
  foldSessionActivity,
  GitCredentialErrorSchema,
  GitCredentialRequestSchema,
  NotificationSchema,
  parseRunnerMessage,
  parseServerMessage,
  parseSessionEvent,
  planProgress,
  PROMPT_SOURCE_KINDS,
  PromptRequestSchema,
  PullRequestDetailSchema,
  PushMessageSchema,
  queuedPrompts,
  ReviewRunSchema,
  runningTasks,
  SecretRedactor,
  SESSION_AUTOMATION_OFF,
  SESSION_EVENT_TYPES,
  SessionAutomationSchema,
  sessionActivityEntries,
  SessionDetailSchema,
  type SessionEvent,
  toPushMessage,
  toSessionPullRequest,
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
      approvalMode: DEFAULT_APPROVAL_MODE,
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
      approvalMode: DEFAULT_APPROVAL_MODE,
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
      'branch.created',
      'branch.pushed',
      'pull_request.requested',
      'pull_request.linked',
      'pull_request.failed',
      'review.submitted',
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

  it('cover every event type they added, and every prompt source', () => {
    const types = new Set(events.map((e) => (e as SessionEvent).type));
    for (const type of [
      'branch.created',
      'branch.pushed',
      'pull_request.requested',
      'pull_request.linked',
      'pull_request.failed',
      'review.submitted',
    ]) {
      expect(types).toContain(type);
    }
    const sources = [...worker, ...reviewer].flatMap((event) =>
      event.type === 'user.message' && event.payload.source !== undefined
        ? [event.payload.source.kind]
        : [],
    );
    expect([...new Set(sources)].sort()).toEqual([...PROMPT_SOURCE_KINDS].sort());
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
