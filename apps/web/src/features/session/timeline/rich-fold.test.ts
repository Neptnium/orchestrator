import {
  runningTasks,
  type EventPayloadInput,
  type SessionEvent,
  type SessionEventType,
} from '@app/protocol';
import { describe, expect, it } from 'vitest';
import { makeEvent } from '../../../../test/fixtures';
import { buildTimeline, foldTimeline, isRichEvent, type TimelineFold } from './fold';
import type {
  FilesChangedItem,
  PlanItem,
  Timeline,
  TimelineItem,
  ToolGroupItem,
  TurnItem,
} from './items';
import { isEmptyItem } from './turn-fold';

const SANDBOX_ID = '00000003-0000-4000-8000-000000000001';
const COMMAND_ID = '00000004-0000-4000-8000-000000000001';
const COMMAND_ID_2 = '00000004-0000-4000-8000-000000000002';

/** Builds a log with consecutive seqs. */
class Log {
  /** The events, seq 1 upwards. */
  readonly events: SessionEvent[] = [];

  /**
   * Appends an event.
   *
   * @param type - Event type.
   * @param payload - Payload input.
   * @returns The log.
   */
  add<T extends SessionEventType>(type: T, payload: EventPayloadInput<T>): this {
    this.events.push(makeEvent(this.events.length + 1, type, payload));
    return this;
  }
}

/**
 * A session created and ready, a prompt, and turn `t-1` started.
 *
 * @returns The log.
 */
function opening(): Log {
  return new Log()
    .add('session.created', { name: 'demo', repoUrl: null, driver: 'fake', sandboxId: SANDBOX_ID })
    .add('session.ready', { workdir: '/workspace', driver: 'fake', runnerVersion: '0.1.0' })
    .add('user.message', { commandId: COMMAND_ID, text: 'Lance les cinq workers' })
    .add('turn.started', { turnId: 't-1' });
}

/** A rich `execute` call payload. */
function exec(toolCallId: string, command: string, turnId = 't-1') {
  return {
    turnId,
    toolCallId,
    name: 'Bash',
    title: command,
    kind: 'execute' as const,
    input: { command },
    command,
  };
}

/** A completed result payload. */
function done(toolCallId: string, output = 'ok', turnId = 't-1') {
  return { turnId, toolCallId, status: 'completed' as const, output, exitCode: 0 };
}

/**
 * Kinds of the items, for compact assertions.
 *
 * @param items - Items.
 * @returns Their kinds.
 */
function kinds(items: readonly TimelineItem[]): string[] {
  return items.map((item) => item.kind);
}

/**
 * Finds the only item of a kind.
 *
 * @param timeline - A timeline.
 * @param kind - Item kind.
 * @returns The item.
 */
function only<K extends TimelineItem['kind']>(
  timeline: Timeline,
  kind: K,
): Extract<TimelineItem, { kind: K }> {
  const found = timeline.items.filter((item) => item.kind === kind);
  expect(found).toHaveLength(1);
  return found[0] as Extract<TimelineItem, { kind: K }>;
}

/**
 * Folds events one by one, as the stream delivers them.
 *
 * @param events - The log.
 * @returns The last result.
 */
function foldOneByOne(events: readonly SessionEvent[]): TimelineFold {
  let fold = foldTimeline(null, []);
  for (let count = 1; count <= events.length; count += 1) {
    fold = foldTimeline(fold, events.slice(0, count));
  }
  return fold;
}

describe('isRichEvent', () => {
  const call = {
    turnId: 't-1',
    toolCallId: 'c-1',
    name: 'Bash',
    title: 'ls',
    kind: 'execute' as const,
    input: {},
  };
  it.each<[string, SessionEvent, boolean]>([
    ['a plain tool call', makeEvent(1, 'tool.call', call), false],
    ['a call with a command', makeEvent(1, 'tool.call', { ...call, command: 'ls' }), true],
    [
      'a call with a description',
      makeEvent(1, 'tool.call', { ...call, description: 'List' }),
      true,
    ],
    ['a call with paths', makeEvent(1, 'tool.call', { ...call, paths: [] }), true],
    [
      'a plain result',
      makeEvent(1, 'tool.result', {
        turnId: 't',
        toolCallId: 'c',
        status: 'completed',
        output: '',
      }),
      false,
    ],
    [
      'a result with an exit code',
      makeEvent(1, 'tool.result', {
        turnId: 't',
        toolCallId: 'c',
        status: 'completed',
        output: '',
        exitCode: 0,
      }),
      true,
    ],
    [
      'a result with files',
      makeEvent(1, 'tool.result', {
        turnId: 't',
        toolCallId: 'c',
        status: 'completed',
        output: '',
        files: [],
      }),
      true,
    ],
    ['a title update', makeEvent(1, 'tool.updated', { turnId: 't', toolCallId: 'c' }), true],
    [
      'a plan',
      makeEvent(1, 'plan.updated', {
        turnId: null,
        planId: 'plan',
        entries: [],
        explanation: null,
      }),
      true,
    ],
    [
      'a task',
      makeEvent(1, 'task.started', {
        taskId: 'b1',
        turnId: null,
        toolCallId: null,
        kind: 'shell',
        title: 'dev server',
        command: 'pnpm dev',
        canStop: true,
      }),
      true,
    ],
    ['a task update', makeEvent(1, 'task.updated', { taskId: 'b1' }), true],
    [
      'a task end',
      makeEvent(1, 'task.ended', {
        taskId: 'b1',
        status: 'completed',
        exitCode: 0,
        summary: null,
        commandId: null,
      }),
      true,
    ],
    [
      'files changed',
      makeEvent(1, 'files.changed', {
        turnId: 't',
        files: [],
        totalFiles: 0,
        linesAdded: 0,
        linesRemoved: 0,
      }),
      true,
    ],
    ['a turn start', makeEvent(1, 'turn.started', { turnId: 't' }), false],
    [
      'a usage snapshot',
      makeEvent(1, 'usage.updated', {
        driver: 'fake',
        accountLabel: null,
        planLabel: null,
        meters: [],
      }),
      false,
    ],
  ])('%s: %s', (_name, event, expected) => {
    expect(isRichEvent(event)).toBe(expected);
  });
});

describe('foldTimeline: logs without rich data', () => {
  it('keeps one item per tool call and a "Worked for" line, as before', () => {
    const log = opening()
      .add('tool.call', { ...exec('c-1', 'ls'), command: undefined })
      .add('tool.result', { turnId: 't-1', toolCallId: 'c-1', status: 'completed', output: 'a' })
      .add('tool.call', { ...exec('c-2', 'pwd'), command: undefined })
      .add('turn.completed', { turnId: 't-1', stopReason: 'end_turn' });
    const timeline = buildTimeline(log.events);
    expect(timeline.rich).toBe(false);
    expect(kinds(timeline.items)).toEqual([
      'note',
      'note',
      'user-message',
      'tool-call',
      'tool-call',
      'turn-end',
    ]);
    expect(timeline.items[3]).toMatchObject({
      title: 'ls',
      command: null,
      description: null,
      paths: [],
      files: [],
      exitCode: null,
      endedAt: log.events[5]?.ts,
    });
    expect(timeline.items[4]).toMatchObject({ status: 'interrupted' });
  });
});

describe('foldTimeline: rich timelines', () => {
  it('groups the consecutive tool calls of a turn', () => {
    const log = opening()
      .add('tool.call', exec('c-1', 'ao session ls'))
      .add('tool.result', done('c-1'))
      .add('tool.call', exec('c-2', 'sp'))
      .add('tool.result', done('c-2'))
      .add('assistant.delta', { turnId: 't-1', messageId: 'm-1', text: 'Voilà.' })
      .add('tool.call', exec('c-3', 'git status'));
    const timeline = buildTimeline(log.events);
    expect(timeline.rich).toBe(true);
    expect(kinds(timeline.items)).toEqual([
      'note',
      'note',
      'user-message',
      'turn',
      'tool-group',
      'assistant-message',
      'tool-group',
    ]);
    const [first, second] = timeline.items.filter(
      (item): item is ToolGroupItem => item.kind === 'tool-group',
    );
    expect(first?.calls.map((call) => [call.toolCallId, call.status, call.exitCode])).toEqual([
      ['c-1', 'completed', 0],
      ['c-2', 'completed', 0],
    ]);
    expect(first?.key).toBe('e5');
    expect(second?.calls.map((call) => [call.toolCallId, call.status])).toEqual([
      ['c-3', 'running'],
    ]);
  });

  it.each<[string, (log: Log) => Log]>([
    [
      'a permission request',
      (log) =>
        log.add('permission.requested', {
          turnId: 't-1',
          requestId: 'p-1',
          toolCallId: null,
          title: 'Run docker compose up -d?',
          description: null,
          options: [{ optionId: 'allow', label: 'Allow', kind: 'allow_once' }],
        }),
    ],
    [
      'a plan card',
      (log) =>
        log.add('plan.updated', {
          turnId: 't-1',
          planId: 'plan',
          entries: [{ content: 'Build', status: 'pending', priority: null }],
          explanation: null,
        }),
    ],
    [
      'reasoning',
      (log) => log.add('reasoning.delta', { turnId: 't-1', messageId: 'r-1', text: 'Hmm' }),
    ],
    [
      'an error',
      (log) => log.add('agent.error', { turnId: 't-1', message: 'Rate limited', fatal: false }),
    ],
  ])('starts a new group after %s', (_name, between) => {
    const log = between(opening().add('tool.call', exec('c-1', 'ls'))).add(
      'tool.call',
      exec('c-2', 'pwd'),
    );
    const groups = buildTimeline(log.events).items.filter((item) => item.kind === 'tool-group');
    expect(groups).toHaveLength(2);
  });

  it('starts a new group for a call of another turn', () => {
    const log = opening()
      .add('tool.call', exec('c-1', 'ls'))
      .add('turn.started', { turnId: 't-2' })
      .add('tool.call', exec('c-2', 'pwd', 't-2'));
    const timeline = buildTimeline(log.events);
    expect(kinds(timeline.items).slice(3)).toEqual(['turn', 'tool-group', 'turn', 'tool-group']);
    // The call of t-1 was cut short when t-2 started.
    expect((timeline.items[4] as ToolGroupItem).calls[0]?.status).toBe('interrupted');
  });

  it('applies title updates, keeping the fields an update leaves out', () => {
    const log = opening()
      .add('tool.call', {
        turnId: 't-1',
        toolCallId: 'c-1',
        name: 'Write',
        title: 'Preparing file…',
        kind: 'edit',
        input: {},
        paths: [{ path: '/tmp/x/r5.md', line: null }],
      })
      .add('tool.updated', {
        turnId: 't-1',
        toolCallId: 'c-1',
        title: 'Write r5.md',
        input: { file_path: '/tmp/x/r5.md', content: '# r5' },
      })
      .add('tool.updated', { turnId: 't-1', toolCallId: 'c-1', description: 'Write the brief' })
      .add('tool.result', {
        turnId: 't-1',
        toolCallId: 'c-1',
        status: 'completed',
        output: '',
        files: [{ path: '/tmp/x/r5.md', added: 11, removed: 0 }],
      });
    const call = only(buildTimeline(log.events), 'tool-group').calls[0];
    expect(call).toMatchObject({
      title: 'Write r5.md',
      input: { file_path: '/tmp/x/r5.md', content: '# r5' },
      description: 'Write the brief',
      paths: [{ path: '/tmp/x/r5.md', line: null }],
      command: null,
      files: [{ path: '/tmp/x/r5.md', added: 11, removed: 0 }],
      resultSeq: 8,
      endedAt: log.events[7]?.ts,
    });
  });

  it('ignores title updates and results of unknown calls', () => {
    const log = opening()
      .add('tool.updated', { turnId: 't-1', toolCallId: 'nope', title: 'x' })
      .add('tool.result', done('nope'));
    expect(kinds(buildTimeline(log.events).items)).toEqual([
      'note',
      'note',
      'user-message',
      'turn',
    ]);
  });

  it('puts a turn head at turn.started and completes it with the turn', () => {
    const running = opening()
      .add('assistant.delta', { turnId: 't-1', messageId: 'm-1', text: 'Je lance.' })
      .add('tool.call', exec('c-1', 'ls'))
      .add('tool.result', done('c-1'))
      .add('assistant.delta', { turnId: 't-1', messageId: 'm-2', text: 'Fini.' });
    const head = only(buildTimeline(running.events), 'turn');
    expect(head).toMatchObject({
      key: 'e4',
      turnId: 't-1',
      startedAt: running.events[3]?.ts,
      endedAt: null,
      stopReason: null,
      usage: null,
      finalMessageKey: 'e8',
    });
    expect(isEmptyItem(head)).toBe(true);

    const completed = running.add('turn.completed', {
      turnId: 't-1',
      stopReason: 'end_turn',
      usage: { inputTokens: 1200, outputTokens: 340 },
    });
    const timeline = buildTimeline(completed.events);
    expect(only(timeline, 'turn')).toMatchObject({
      endedAt: completed.events[8]?.ts,
      stopReason: 'end_turn',
      usage: { inputTokens: 1200, outputTokens: 340 },
    });
    expect(kinds(timeline.items)).not.toContain('turn-end');
    expect(timeline.activeTurnId).toBeNull();
  });

  it('adds a completed head for a turn whose start is missing', () => {
    const log = new Log()
      .add('session.created', { name: 'x', repoUrl: null, driver: 'fake', sandboxId: SANDBOX_ID })
      .add('tool.call', exec('c-1', 'ls'))
      .add('turn.completed', { turnId: 't-1', stopReason: 'cancelled' });
    expect(buildTimeline(log.events).items.at(-1)).toMatchObject({
      kind: 'turn',
      startedAt: null,
      stopReason: 'cancelled',
    });
  });

  it('marks running calls interrupted when the turn completes or the session ends', () => {
    const log = opening()
      .add('tool.call', exec('c-1', 'pnpm test'))
      .add('tool.call', exec('c-2', 'pnpm build'))
      .add('tool.result', done('c-2'))
      .add('turn.completed', { turnId: 't-1', stopReason: 'cancelled' });
    expect(only(buildTimeline(log.events), 'tool-group').calls.map((c) => c.status)).toEqual([
      'interrupted',
      'completed',
    ]);

    const crashed = opening().add('tool.call', exec('c-1', 'pnpm test')).add('session.crashed', {
      reason: 'oom_killed',
      exitCode: 137,
      oomKilled: true,
      message: 'Out of memory',
    });
    expect(only(buildTimeline(crashed.events), 'tool-group').calls[0]?.status).toBe('interrupted');
  });

  it('keeps one plan card per plan and turn, updated in place', () => {
    const step = (content: string, status: 'pending' | 'in_progress' | 'completed') => ({
      content,
      status,
      priority: null,
    });
    const log = opening()
      .add('plan.updated', {
        turnId: 't-1',
        planId: 'plan',
        entries: [step('Scaffold', 'in_progress'), step('Build', 'pending')],
        explanation: null,
      })
      .add('tool.call', exec('c-1', 'mkdir chal'))
      .add('plan.updated', {
        turnId: 't-1',
        planId: 'plan',
        entries: [step('Scaffold', 'completed'), step('Build', 'in_progress')],
        explanation: 'Image first',
      })
      .add('plan.updated', {
        turnId: 't-1',
        planId: 'other',
        entries: [step('Review', 'pending')],
        explanation: null,
      })
      .add('turn.completed', { turnId: 't-1', stopReason: 'end_turn' })
      .add('plan.updated', {
        turnId: null,
        planId: 'plan',
        entries: [step('Push', 'pending')],
        explanation: null,
      });
    const timeline = buildTimeline(log.events);
    const plans = timeline.items.filter((item): item is PlanItem => item.kind === 'plan');
    expect(plans.map((plan) => [plan.key, plan.turnId, plan.planId, plan.updatedSeq])).toEqual([
      ['e5', 't-1', 'plan', 7],
      ['e8', 't-1', 'other', 8],
      ['e10', null, 'plan', 10],
    ]);
    expect(plans[0]).toMatchObject({
      entries: [step('Scaffold', 'completed'), step('Build', 'in_progress')],
      explanation: 'Image first',
    });
    expect(kinds(timeline.items).indexOf('plan')).toBe(4);
  });

  it('keeps a removed plan as an empty card that draws nothing', () => {
    const log = opening()
      .add('plan.updated', {
        turnId: 't-1',
        planId: 'plan',
        entries: [{ content: 'Build', status: 'pending', priority: 'high' }],
        explanation: null,
      })
      .add('plan.updated', { turnId: 't-1', planId: 'plan', entries: [], explanation: null });
    const plan = only(buildTimeline(log.events), 'plan');
    expect(plan.entries).toEqual([]);
    expect(isEmptyItem(plan)).toBe(true);
  });

  describe('a plan whose turn ended', () => {
    /** A plan of `t-1` (or between turns) at 1/2, its second step in progress. */
    const halfDone = (turnId: string | null = 't-1', planId = 'plan') => ({
      turnId,
      planId,
      entries: [
        { content: 'Scaffold', status: 'completed' as const, priority: null },
        { content: 'Build', status: 'in_progress' as const, priority: null },
      ],
      explanation: null,
    });

    it.each(['end_turn', 'cancelled', 'max_tokens', 'refusal', 'error'] as const)(
      'is ended once its turn completed with %s, its steps as the agent sent them',
      (stopReason) => {
        const log = opening().add('plan.updated', halfDone());
        expect(only(buildTimeline(log.events), 'plan')).toMatchObject({ ended: false });
        log.add('turn.completed', { turnId: 't-1', stopReason });
        const plan = only(buildTimeline(log.events), 'plan');
        expect(plan).toMatchObject({ ended: true });
        expect(plan.entries).toEqual(halfDone().entries);
      },
    );

    it('is ended when the session ends during its turn', () => {
      const log = opening()
        .add('plan.updated', halfDone())
        .add('session.stopped', { reason: 'user' });
      expect(only(buildTimeline(log.events), 'plan')).toMatchObject({ ended: true });
    });

    it('is ended when another turn starts before its turn completed', () => {
      const log = opening()
        .add('plan.updated', halfDone())
        .add('turn.started', { turnId: 't-2' })
        .add('plan.updated', halfDone('t-2'));
      const plans = buildTimeline(log.events).items.filter((item) => item.kind === 'plan');
      expect(plans).toMatchObject([
        { turnId: 't-1', ended: true },
        { turnId: 't-2', ended: false },
      ]);
    });

    it('stays ended when its turn reports it again, and is ended at once if new', () => {
      const log = opening()
        .add('plan.updated', halfDone())
        .add('turn.completed', { turnId: 't-1', stopReason: 'cancelled' })
        .add('plan.updated', halfDone())
        .add('plan.updated', halfDone('t-1', 'late'));
      const plans = buildTimeline(log.events).items.filter((item) => item.kind === 'plan');
      expect(plans).toMatchObject([
        { planId: 'plan', updatedSeq: 7, ended: true },
        { planId: 'late', ended: true },
      ]);
    });

    it('between turns, stays open until the session ends', () => {
      const log = opening()
        .add('turn.completed', { turnId: 't-1', stopReason: 'end_turn' })
        .add('plan.updated', halfDone(null))
        .add('user.message', { commandId: COMMAND_ID_2, text: 'Et ensuite ?' })
        .add('turn.started', { turnId: 't-2' })
        .add('turn.completed', { turnId: 't-2', stopReason: 'end_turn' });
      expect(only(buildTimeline(log.events), 'plan')).toMatchObject({ ended: false });
      log.add('session.crashed', {
        reason: 'container_exited',
        exitCode: 1,
        oomKilled: false,
        message: 'gone',
      });
      expect(only(buildTimeline(log.events), 'plan')).toMatchObject({ ended: true });
    });
  });

  it('adds the files a turn changed before its end', () => {
    const files = [
      {
        path: 'osint_multi_speed-trap_qr/challenge.toml',
        change: 'modified' as const,
        previousPath: null,
        added: 3,
        removed: 0,
      },
    ];
    const log = opening()
      .add('files.changed', { turnId: 't-1', files, totalFiles: 4, linesAdded: 9, linesRemoved: 2 })
      .add('turn.completed', { turnId: 't-1', stopReason: 'end_turn' });
    const item: FilesChangedItem = only(buildTimeline(log.events), 'files-changed');
    expect(item).toMatchObject({ turnId: 't-1', files, totalFiles: 4, linesAdded: 9 });
  });

  it('gives errors their turn', () => {
    const log = opening().add('agent.error', {
      turnId: 't-1',
      message: 'Rate limited',
      fatal: false,
    });
    expect(only(buildTimeline(log.events), 'error')).toMatchObject({
      turnId: 't-1',
      code: null,
    });
  });
});

describe('foldTimeline: background tasks', () => {
  const started = (taskId: string, title = `task ${taskId}`) =>
    ({
      taskId,
      turnId: 't-1',
      toolCallId: null,
      kind: 'shell',
      title,
      command: 'pnpm dev',
      canStop: true,
    }) as const;
  const ended = (taskId: string) =>
    ({ taskId, status: 'completed', exitCode: 0, summary: null, commandId: null }) as const;

  it.each<[string, (log: Log) => Log, string[]]>([
    ['none', (log) => log, []],
    ['one started', (log) => log.add('task.started', started('b1')), ['b1']],
    [
      'two, the first ended',
      (log) =>
        log
          .add('task.started', started('b1'))
          .add('task.started', started('b2'))
          .add('task.ended', ended('b1')),
      ['b2'],
    ],
    [
      'progress and a new title',
      (log) =>
        log
          .add('task.started', started('b1'))
          .add('task.updated', { taskId: 'b1', title: 'Watch CI', summary: '3/5 checks' })
          .add('task.updated', { taskId: 'b1', summary: null })
          .add('task.updated', { taskId: 'nope', title: 'x' }),
      ['b1'],
    ],
    [
      'restarted (moves last)',
      (log) =>
        log
          .add('task.started', started('b1'))
          .add('task.started', started('b2'))
          .add('task.started', started('b1', 'again')),
      ['b2', 'b1'],
    ],
    [
      'the runner detached',
      (log) =>
        log
          .add('task.started', started('b1'))
          .add('session.detached', { reason: 'stop requested' }),
      [],
    ],
    [
      'the session stopped',
      (log) => log.add('task.started', started('b1')).add('session.stopped', { reason: 'user' }),
      [],
    ],
    ['an unknown task ended', (log) => log.add('task.ended', ended('nope')), []],
  ])('lists the running tasks like the protocol: %s', (_name, build, ids) => {
    const { events } = build(opening());
    const timeline = buildTimeline(events);
    expect(timeline.tasks.map((task) => task.taskId)).toEqual(ids);
    expect(timeline.tasks).toEqual(runningTasks(events));
    expect(foldOneByOne(events).timeline.tasks).toEqual(runningTasks(events));
  });

  it('keeps the same items while only the tasks change', () => {
    const log = opening().add('task.started', started('b1'));
    const before = foldTimeline(null, log.events);
    const after = foldTimeline(
      before,
      log
        .add('task.updated', { taskId: 'b1', summary: '3 clients' })
        .add('usage.updated', { driver: 'fake', accountLabel: null, planLabel: null, meters: [] })
        .events,
    );
    expect(after.timeline.tasks).not.toBe(before.timeline.tasks);
    expect(after.timeline.items).toBe(before.timeline.items);
    expect(after.timeline.lastSeq).toBe(before.timeline.lastSeq + 2);
  });

  it('keeps the same task list while no task changes', () => {
    const log = opening().add('task.started', started('b1'));
    const before = foldTimeline(null, log.events);
    const after = foldTimeline(
      before,
      log.add('assistant.delta', { turnId: 't-1', messageId: 'm', text: 'x' }).events,
    );
    expect(after.timeline.tasks).toBe(before.timeline.tasks);
  });
});

/** Logs of every shape, for the incremental and full folds to agree on. */
const LOGS: [string, SessionEvent[]][] = [
  [
    'old log with a permission and a crash',
    opening()
      .add('assistant.delta', { turnId: 't-1', messageId: 'm-1', text: 'Je ' })
      .add('assistant.delta', { turnId: 't-1', messageId: 'm-1', text: 'regarde.' })
      .add('tool.call', { ...exec('c-1', 'ls'), command: undefined })
      .add('tool.result', { turnId: 't-1', toolCallId: 'c-1', status: 'completed', output: 'a' })
      .add('permission.requested', {
        turnId: 't-1',
        requestId: 'p-1',
        toolCallId: null,
        title: 'Allow?',
        description: null,
        options: [{ optionId: 'allow', label: 'Allow', kind: 'allow_once' }],
      })
      .add('session.crashed', {
        reason: 'container_exited',
        exitCode: 1,
        oomKilled: false,
        message: 'gone',
      }).events,
  ],
  [
    'rich log with two turns, plan, tasks and files',
    opening()
      .add('reasoning.delta', { turnId: 't-1', messageId: 'r-1', text: 'Plan' })
      .add('plan.updated', {
        turnId: 't-1',
        planId: 'plan',
        entries: [{ content: 'Build', status: 'in_progress', priority: null }],
        explanation: null,
      })
      .add('tool.call', exec('c-1', 'pnpm build'))
      .add('tool.updated', { turnId: 't-1', toolCallId: 'c-1', description: 'Build the image' })
      .add('task.started', {
        taskId: 'b1',
        turnId: 't-1',
        toolCallId: 'c-1',
        kind: 'shell',
        title: 'Build',
        command: 'pnpm build',
        canStop: false,
      })
      .add('tool.result', done('c-1'))
      .add('assistant.delta', { turnId: 't-1', messageId: 'm-1', text: 'Image prête.' })
      .add('plan.updated', {
        turnId: 't-1',
        planId: 'plan',
        entries: [{ content: 'Build', status: 'completed', priority: null }],
        explanation: null,
      })
      .add('files.changed', {
        turnId: 't-1',
        files: [{ path: 'a.md', change: 'added', previousPath: null, added: 2, removed: null }],
        totalFiles: 1,
        linesAdded: 2,
        linesRemoved: 0,
      })
      .add('turn.completed', { turnId: 't-1', stopReason: 'end_turn' })
      .add('user.message', { commandId: COMMAND_ID_2, text: 'Et ensuite ?' })
      .add('turn.started', { turnId: 't-2' })
      .add('task.ended', {
        taskId: 'b1',
        status: 'completed',
        exitCode: 0,
        summary: null,
        commandId: null,
      })
      .add('assistant.delta', { turnId: 't-2', messageId: 'm-1', text: 'Je pousse' }).events,
  ],
  [
    'rich log with a turn cancelled during its plan',
    opening()
      .add('plan.updated', {
        turnId: 't-1',
        planId: 'plan',
        entries: [
          { content: 'Scaffold', status: 'completed', priority: null },
          { content: 'Build', status: 'in_progress', priority: null },
        ],
        explanation: null,
      })
      .add('tool.call', exec('c-1', 'pnpm build'))
      .add('turn.completed', { turnId: 't-1', stopReason: 'cancelled' })
      .add('plan.updated', {
        turnId: null,
        planId: 'plan',
        entries: [{ content: 'Push', status: 'in_progress', priority: null }],
        explanation: null,
      })
      .add('session.stopped', { reason: 'user' }).events,
  ],
];

describe('foldTimeline: incremental', () => {
  it.each(LOGS)('%s: folding event by event gives the full fold', (_name, events) => {
    expect(foldOneByOne(events).timeline).toEqual(buildTimeline(events));
  });

  it.each(LOGS)('%s: folding in batches gives the full fold', (_name, events) => {
    let fold = foldTimeline(null, events.slice(0, 3));
    fold = foldTimeline(fold, events.slice(0, 9));
    fold = foldTimeline(fold, events);
    expect(fold.timeline).toEqual(buildTimeline(events));
  });

  it('replaces only the items an event changes', () => {
    const log = opening()
      .add('assistant.delta', { turnId: 't-1', messageId: 'm-1', text: 'Je lance' })
      .add('tool.call', exec('c-1', 'ls'))
      .add('tool.call', exec('c-2', 'pwd'))
      .add('tool.call', exec('c-3', 'id'))
      .add('assistant.delta', { turnId: 't-1', messageId: 'm-2', text: 'Et' });
    const before = foldTimeline(null, log.events);
    const after = foldTimeline(before, log.add('tool.result', done('c-2')).events);
    const [a, b] = [before.timeline.items, after.timeline.items];
    expect(b).not.toBe(a);
    expect(b).toHaveLength(a.length);
    const changed = b.flatMap((item, index) => (item === a[index] ? [] : [item.key]));
    expect(changed).toEqual(['e6']);
    const group = b[5] as ToolGroupItem;
    const previous = a[5] as ToolGroupItem;
    expect(group.calls[0]).toBe(previous.calls[0]);
    expect(group.calls[1]).not.toBe(previous.calls[1]);
    expect(group.calls[1]?.status).toBe('completed');
    expect(previous.calls[1]?.status).toBe('running');
  });

  it('changes only the streaming message and the item that stops streaming', () => {
    const log = opening().add('assistant.delta', { turnId: 't-1', messageId: 'm-1', text: 'A' });
    const first = foldTimeline(null, log.events);
    const second = foldTimeline(
      first,
      log.add('assistant.delta', { turnId: 't-1', messageId: 'm-1', text: 'B' }).events,
    );
    expect(second.timeline.items.slice(0, -1)).toEqual(first.timeline.items.slice(0, -1));
    second.timeline.items.slice(0, -1).forEach((item, index) => {
      expect(item).toBe(first.timeline.items[index]);
    });
    expect(second.timeline.items.at(-1)).toMatchObject({ text: 'AB', streaming: true });
    expect(first.timeline.items.at(-1)).toMatchObject({ text: 'A', streaming: true });

    const third = foldTimeline(second, log.add('tool.call', exec('c-1', 'ls')).events);
    expect(third.timeline.items.at(-2)).toMatchObject({ text: 'AB', streaming: false });
    expect(second.timeline.items.at(-1)).toMatchObject({ streaming: true });
  });

  it('returns the previous result when nothing was added, and the same result twice', () => {
    const { events } = opening();
    const fold = foldTimeline(null, events);
    expect(foldTimeline(fold, events)).toBe(fold);
    expect(foldTimeline(fold, [...events])).toBe(fold);
    const longer = [
      ...events,
      makeEvent(5, 'assistant.delta', { turnId: 't-1', messageId: 'm', text: 'x' }),
    ];
    const next = foldTimeline(fold, longer);
    expect(foldTimeline(fold, longer)).toBe(next);
  });

  it('folds everything again from a stale result', () => {
    const { events } = opening();
    const base = foldTimeline(null, events);
    const a = [
      ...events,
      makeEvent(5, 'assistant.delta', { turnId: 't-1', messageId: 'm', text: 'A' }),
    ];
    const b = [
      ...events,
      makeEvent(5, 'assistant.delta', { turnId: 't-1', messageId: 'm', text: 'B' }),
    ];
    foldTimeline(base, a);
    // `base` no longer matches its state: the fold starts over and is still right.
    expect(foldTimeline(base, b).timeline).toEqual(buildTimeline(b));
  });

  it('folds everything again when an older event is inserted', () => {
    const log = opening()
      .add('assistant.delta', { turnId: 't-1', messageId: 'm-1', text: 'A' })
      .add('assistant.delta', { turnId: 't-1', messageId: 'm-1', text: 'C' });
    const all = log.events;
    const gap = [...all.slice(0, 4), ...all.slice(5)];
    const fold = foldTimeline(null, gap);
    expect(fold.timeline.items.at(-1)).toMatchObject({ text: 'C' });
    expect(foldTimeline(fold, all).timeline).toEqual(buildTimeline(all));
    expect(foldTimeline(fold, all).timeline.items.at(-1)).toMatchObject({ text: 'AC' });
  });

  it('switches to the rich timeline at the first rich event', () => {
    const log = opening()
      .add('tool.call', { ...exec('c-1', 'ls'), command: undefined })
      .add('tool.call', { ...exec('c-2', 'pwd'), command: undefined });
    const plain = foldTimeline(null, log.events);
    expect(plain.timeline.rich).toBe(false);
    expect(kinds(plain.timeline.items).slice(3)).toEqual(['tool-call', 'tool-call']);
    const rich = foldTimeline(
      plain,
      log.add('tool.updated', { turnId: 't-1', toolCallId: 'c-2', title: 'pwd -P' }).events,
    );
    expect(rich.timeline.rich).toBe(true);
    expect(kinds(rich.timeline.items).slice(3)).toEqual(['turn', 'tool-group']);
    expect(rich.timeline).toEqual(buildTimeline(log.events));
  });

  it('never changes a published timeline', () => {
    const log = opening().add('tool.call', exec('c-1', 'ls'));
    const fold = foldTimeline(null, log.events);
    const snapshot = structuredClone(fold.timeline);
    foldTimeline(
      fold,
      log.add('tool.result', done('c-1')).add('turn.completed', {
        turnId: 't-1',
        stopReason: 'end_turn',
      }).events,
    );
    expect(fold.timeline).toEqual(snapshot);
    expect((fold.timeline.items.at(-1) as ToolGroupItem).calls[0]?.status).toBe('running');
    expect((fold.timeline.items[3] as TurnItem).endedAt).toBeNull();
  });
});
