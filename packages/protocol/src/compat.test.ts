import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  CreateSessionRequestSchema,
  DEFAULT_APPROVAL_MODE,
  DriverInfoSchema,
  foldSessionActivity,
  parseRunnerMessage,
  parseServerMessage,
  parseSessionEvent,
  planProgress,
  PromptRequestSchema,
  queuedPrompts,
  runningTasks,
  SecretRedactor,
  SESSION_EVENT_TYPES,
  SessionDetailSchema,
  type SessionEvent,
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
