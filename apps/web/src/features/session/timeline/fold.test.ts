import { describe, expect, it } from 'vitest';
import { makeEvent } from '../../../../test/fixtures';
import { buildTimeline, foldTimeline } from './fold';
import type { TextItem, TimelineItem } from './items';

const SANDBOX_ID = '3b4f6a1d-0000-4000-8000-000000000001';
const COMMAND_ID = '0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2e60';
const COMMAND_ID_2 = '0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2e61';

const created = makeEvent(1, 'session.created', {
  name: 'Fix login bug',
  repoUrl: 'https://github.com/octocat/Hello-World.git',
  driver: 'fake',
  sandboxId: SANDBOX_ID,
});
const cloning = makeEvent(2, 'workspace.cloning', {
  repoUrl: 'https://github.com/octocat/Hello-World.git',
});
const workspaceReady = makeEvent(3, 'workspace.ready', {
  path: '/data/workspace/Hello-World',
  repoUrl: 'https://github.com/octocat/Hello-World.git',
  commit: '7fd1a60b01f91b314f59955a4e4d4e80d8edf11d',
});
const ready = makeEvent(4, 'session.ready', {
  workdir: '/data/workspace/Hello-World',
  driver: 'fake',
  runnerVersion: '0.0.0',
});
const prompt = makeEvent(5, 'user.message', { commandId: COMMAND_ID, text: 'Add a health check' });
const turnStarted = makeEvent(6, 'turn.started', { turnId: 't-1' });

/** History up to the start of the first turn. */
const preamble = [created, cloning, workspaceReady, ready, prompt, turnStarted];

/**
 * Returns the kinds of the items, for compact assertions.
 *
 * @param items - Timeline items.
 * @returns Their kinds.
 */
function kinds(items: readonly TimelineItem[]): string[] {
  return items.map((item) => item.kind);
}

// Logs without rich-timeline data: the fold gives exactly the items it gave
// before the rich timeline.
describe('buildTimeline', () => {
  it('returns an empty timeline for no events', () => {
    const timeline = buildTimeline([]);
    expect(timeline).toEqual({
      items: [],
      status: 'provisioning',
      activeTurnId: null,
      activeTurnStartedAt: null,
      terminal: null,
      lastSeq: 0,
      rich: false,
      tasks: [],
    });
  });

  it('turns lifecycle events into notes and the prompt into a user message', () => {
    const timeline = buildTimeline(preamble);
    expect(kinds(timeline.items)).toEqual(['note', 'note', 'note', 'note', 'user-message']);
    expect(timeline.items[0]).toMatchObject({
      text: 'Session created (driver fake)',
      detail: 'https://github.com/octocat/Hello-World.git',
    });
    expect(timeline.items[1]).toMatchObject({ text: 'Cloning repository…' });
    expect(timeline.items[2]).toMatchObject({
      text: 'Workspace ready',
      detail: '/data/workspace/Hello-World @ 7fd1a60',
    });
    expect(timeline.items[3]).toMatchObject({ text: 'Agent ready' });
    expect(timeline.items[4]).toMatchObject({
      kind: 'user-message',
      text: 'Add a health check',
      commandId: COMMAND_ID,
      seq: 5,
      key: 'e5',
    });
    expect(timeline.status).toBe('running');
    expect(timeline.activeTurnId).toBe('t-1');
    expect(timeline.lastSeq).toBe(6);
  });

  it('shows an empty workspace without a commit', () => {
    const empty = makeEvent(2, 'workspace.ready', {
      path: '/data/workspace',
      repoUrl: null,
      commit: null,
    });
    expect(buildTimeline([empty]).items[0]).toMatchObject({ detail: '/data/workspace' });
  });

  it('F03: shows a possible loss of history as a note', () => {
    const marker = makeEvent(7, 'session.history_incomplete', {
      reason: 'crash',
      lastStoredSeq: 6,
      message: 'The sandbox crashed; events it had not sent yet are lost.',
    });
    expect(buildTimeline([...preamble, marker]).items.at(-1)).toMatchObject({
      kind: 'note',
      text: 'History may be incomplete',
    });
  });

  it('shows a connection the egress proxy refused as a note naming the host', () => {
    const denied = makeEvent(7, 'network.denied', { host: 'pypi.org', port: 443 });
    expect(buildTimeline([...preamble, denied]).items.at(-1)).toMatchObject({
      kind: 'note',
      noteKind: 'network',
      text: 'Network access blocked',
      detail: "pypi.org:443 is not on the sandbox's allowlist",
    });
    const ipv6 = makeEvent(8, 'network.denied', { host: '2001:db8::1', port: 8080 });
    expect(buildTimeline([...preamble, ipv6]).items.at(-1)).toMatchObject({
      detail: "[2001:db8::1]:8080 is not on the sandbox's allowlist",
    });
  });

  it('marks an action refused in Auto, with the reason the agent gave', () => {
    const refused = makeEvent(7, 'action.refused', {
      turnId: 't-1',
      toolCallId: 'call-rm',
      reason: 'Deletes the whole disk',
    });
    expect(buildTimeline([...preamble, refused]).items.at(-1)).toMatchObject({
      kind: 'note',
      noteKind: 'refused',
      text: 'Action refused in Auto',
      detail: 'Deletes the whole disk',
    });
  });

  it('clears the active turn and abandons its permission when recovery starts', () => {
    const timeline = buildTimeline([
      ...preamble,
      makeEvent(7, 'permission.requested', {
        turnId: 't-1',
        requestId: 'permission',
        toolCallId: null,
        title: 'Allow?',
        description: null,
        options: [{ optionId: 'allow', label: 'Allow', kind: 'allow_once' }],
      }),
      makeEvent(8, 'session.recovering', {
        lastStoredSeq: 7,
        message: 'Send the unfinished prompt again.',
      }),
    ]);
    expect(timeline.status).toBe('provisioning');
    expect(timeline.activeTurnId).toBeNull();
    expect(timeline.items.find((item) => item.kind === 'permission')).toMatchObject({
      state: 'abandoned',
    });
    expect(timeline.items.at(-1)).toMatchObject({ text: 'Recovering session' });
  });

  it('concatenates assistant deltas per message and marks the last one streaming', () => {
    const timeline = buildTimeline([
      ...preamble,
      makeEvent(7, 'assistant.delta', { turnId: 't-1', messageId: 'm-1', text: "I'll start " }),
      makeEvent(8, 'assistant.delta', { turnId: 't-1', messageId: 'm-1', text: 'by reading.' }),
    ]);
    const last = timeline.items.at(-1);
    expect(last).toMatchObject({
      kind: 'assistant-message',
      messageId: 'm-1',
      text: "I'll start by reading.",
      streaming: true,
      seq: 7,
    });
    expect(timeline.items).toHaveLength(6);
  });

  it('keeps deltas of one message at the position of their first chunk', () => {
    const timeline = buildTimeline([
      ...preamble,
      makeEvent(7, 'assistant.delta', { turnId: 't-1', messageId: 'm-1', text: 'A' }),
      makeEvent(8, 'reasoning.delta', { turnId: 't-1', messageId: 'm-1', text: 'thinking' }),
      makeEvent(9, 'assistant.delta', { turnId: 't-1', messageId: 'm-2', text: 'C' }),
      makeEvent(10, 'assistant.delta', { turnId: 't-1', messageId: 'm-1', text: 'B' }),
    ]);
    const texts = timeline.items.filter(
      (item): item is TextItem => item.kind === 'assistant-message' || item.kind === 'reasoning',
    );
    expect(texts.map((item) => [item.kind, item.text, item.streaming])).toEqual([
      ['assistant-message', 'AB', false],
      ['reasoning', 'thinking', false],
      ['assistant-message', 'C', true],
    ]);
  });

  it('stops streaming when the turn completes and adds a separator', () => {
    const timeline = buildTimeline([
      ...preamble,
      makeEvent(7, 'reasoning.delta', { turnId: 't-1', messageId: 'r-1', text: 'Hmm' }),
      makeEvent(8, 'assistant.delta', { turnId: 't-1', messageId: 'm-1', text: 'Done.' }),
      makeEvent(9, 'turn.completed', {
        turnId: 't-1',
        stopReason: 'end_turn',
        usage: { inputTokens: 1200, outputTokens: 340 },
      }),
    ]);
    expect(kinds(timeline.items).slice(-3)).toEqual(['reasoning', 'assistant-message', 'turn-end']);
    expect(timeline.items.at(-2)).toMatchObject({ streaming: false });
    expect(timeline.items.at(-1)).toMatchObject({
      kind: 'turn-end',
      turnId: 't-1',
      stopReason: 'end_turn',
      usage: { inputTokens: 1200, outputTokens: 340 },
      // Timestamp of turn.started, for "Worked for 52s".
      startedAt: turnStarted.ts,
    });
    expect(timeline.status).toBe('ready');
    expect(timeline.activeTurnId).toBeNull();
    expect(timeline.activeTurnStartedAt).toBeNull();
  });

  it('reports when the running turn started and what each note is about', () => {
    const timeline = buildTimeline(preamble);
    expect(timeline.activeTurnStartedAt).toBe(turnStarted.ts);
    expect(timeline.items.flatMap((item) => (item.kind === 'note' ? [item.noteKind] : []))).toEqual(
      ['created', 'cloning', 'workspace', 'ready'],
    );
  });

  it('marks streaming reasoning when it is the latest item of the running turn', () => {
    const timeline = buildTimeline([
      ...preamble,
      makeEvent(7, 'reasoning.delta', { turnId: 't-1', messageId: 'r-1', text: 'Hmm' }),
    ]);
    expect(timeline.items.at(-1)).toMatchObject({ kind: 'reasoning', streaming: true });
  });

  it('merges a tool result into its call card', () => {
    const call = makeEvent(7, 'tool.call', {
      turnId: 't-1',
      toolCallId: 'c-1',
      name: 'read_file',
      title: 'Read package.json',
      kind: 'read',
      input: { path: 'package.json' },
    });
    const running = buildTimeline([...preamble, call]);
    expect(running.items.at(-1)).toMatchObject({
      kind: 'tool-call',
      toolKind: 'read',
      name: 'read_file',
      title: 'Read package.json',
      input: { path: 'package.json' },
      status: 'running',
      output: null,
    });

    const done = buildTimeline([
      ...preamble,
      call,
      makeEvent(8, 'tool.result', {
        turnId: 't-1',
        toolCallId: 'c-1',
        status: 'failed',
        output: 'x'.repeat(10),
        truncated: true,
        blobKey: 'sessions/abc/c-1',
      }),
    ]);
    expect(done.items).toHaveLength(running.items.length);
    expect(done.items.at(-1)).toMatchObject({
      status: 'failed',
      output: 'xxxxxxxxxx',
      truncated: true,
      blobKey: 'sessions/abc/c-1',
    });
  });

  it('applies tool result defaults and ignores results without a call', () => {
    const timeline = buildTimeline([
      ...preamble,
      makeEvent(7, 'tool.call', {
        turnId: 't-1',
        toolCallId: 'c-1',
        name: 'bash',
        title: 'Run ls',
        kind: 'execute',
        input: 'ls',
      }),
      makeEvent(8, 'tool.result', {
        turnId: 't-1',
        toolCallId: 'c-1',
        status: 'completed',
        output: 'a\nb\n',
      }),
      makeEvent(9, 'tool.result', {
        turnId: 't-1',
        toolCallId: 'unknown',
        status: 'completed',
        output: '',
      }),
    ]);
    expect(timeline.items.at(-1)).toMatchObject({
      status: 'completed',
      output: 'a\nb\n',
      truncated: false,
      blobKey: null,
    });
    expect(kinds(timeline.items).filter((kind) => kind === 'tool-call')).toHaveLength(1);
  });

  it('marks a tool call without result as interrupted once the turn ends', () => {
    const timeline = buildTimeline([
      ...preamble,
      makeEvent(7, 'tool.call', {
        turnId: 't-1',
        toolCallId: 'c-1',
        name: 'bash',
        title: 'Run tests',
        kind: 'execute',
        input: { command: 'npm test' },
      }),
      makeEvent(8, 'turn.completed', { turnId: 't-1', stopReason: 'cancelled' }),
    ]);
    expect(timeline.items.at(-2)).toMatchObject({ kind: 'tool-call', status: 'interrupted' });
    expect(timeline.items.at(-1)).toMatchObject({
      kind: 'turn-end',
      stopReason: 'cancelled',
      usage: null,
    });
  });

  it('tracks a permission request from pending to resolved', () => {
    const requested = makeEvent(7, 'permission.requested', {
      turnId: 't-1',
      requestId: 'p-1',
      toolCallId: 'c-2',
      title: 'Run `npm test`',
      description: 'The agent wants to execute a shell command.',
      options: [
        { optionId: 'allow', label: 'Allow', kind: 'allow_once' },
        { optionId: 'deny', label: 'Deny', kind: 'reject_once' },
      ],
    });
    const pending = buildTimeline([...preamble, requested]);
    expect(pending.status).toBe('waiting_permission');
    expect(pending.items.at(-1)).toMatchObject({
      kind: 'permission',
      requestId: 'p-1',
      title: 'Run `npm test`',
      state: 'pending',
      resolution: null,
    });

    const resolved = buildTimeline([
      ...preamble,
      requested,
      makeEvent(8, 'permission.resolved', {
        turnId: 't-1',
        requestId: 'p-1',
        decision: 'deny',
        optionId: 'deny',
        source: 'user',
      }),
    ]);
    expect(resolved.status).toBe('running');
    expect(resolved.items).toHaveLength(pending.items.length);
    expect(resolved.items.at(-1)).toMatchObject({
      state: 'resolved',
      resolution: { decision: 'deny', optionId: 'deny', source: 'user' },
    });
  });

  it('marks an unanswered permission request as abandoned when the session ends', () => {
    const timeline = buildTimeline([
      ...preamble,
      makeEvent(7, 'permission.requested', {
        turnId: 't-1',
        requestId: 'p-1',
        toolCallId: null,
        title: 'Write file',
        description: null,
        options: [{ optionId: 'ok', label: 'OK', kind: 'allow_once' }],
      }),
      makeEvent(8, 'session.crashed', {
        reason: 'container_exited',
        exitCode: 1,
        oomKilled: false,
        message: 'Sandbox container exited',
      }),
    ]);
    expect(timeline.items.at(-2)).toMatchObject({ kind: 'permission', state: 'abandoned' });
  });

  it.each([COMMAND_ID_2, undefined])(
    'places a queued prompt at the start of its turn (%s)',
    (commandId) => {
      const queued = [
        ...preamble,
        makeEvent(7, 'user.message', { commandId: COMMAND_ID_2, text: 'Again' }),
        makeEvent(8, 'assistant.delta', { turnId: 't-1', messageId: 'm-1', text: 'First' }),
        makeEvent(9, 'turn.completed', { turnId: 't-1', stopReason: 'end_turn' }),
      ];
      const events = [
        ...queued,
        makeEvent(10, 'turn.started', { turnId: 't-2', commandId }),
        makeEvent(11, 'assistant.delta', { turnId: 't-2', messageId: 'm-1', text: 'Second' }),
      ];
      const waiting = foldTimeline(null, queued);
      const { timeline } = foldTimeline(waiting, events);
      expect(timeline).toEqual(buildTimeline(events));
      expect(kinds(timeline.items).slice(5)).toEqual([
        'assistant-message',
        'turn-end',
        'user-message',
        'assistant-message',
      ]);
      expect(timeline.items[5]).toMatchObject({ text: 'First', streaming: false });
      expect(timeline.items[8]).toMatchObject({ text: 'Second', streaming: true, turnId: 't-2' });
      expect(timeline.activeTurnId).toBe('t-2');
      expect(timeline.status).toBe('running');
      expect(kinds(waiting.timeline.items).slice(5)).toEqual(['assistant-message', 'turn-end']);
    },
  );

  it('shows the edited text, files, and original author when the queued prompt starts', () => {
    const attachments = [
      { id: COMMAND_ID, name: 'updated.txt', mediaType: 'text/plain', size: 12 },
    ];
    const queued = [
      ...preamble,
      makeEvent(7, 'user.message', {
        commandId: COMMAND_ID_2,
        authorId: COMMAND_ID,
        text: 'Before',
      }),
      makeEvent(8, 'prompt.edited', {
        commandId: COMMAND_ID,
        promptCommandId: COMMAND_ID_2,
        actorId: COMMAND_ID,
        text: 'After',
        attachments,
      }),
    ];
    const waiting = foldTimeline(null, queued);
    const events = [
      ...queued,
      makeEvent(9, 'turn.completed', { turnId: 't-1', stopReason: 'end_turn' }),
      makeEvent(10, 'turn.started', { turnId: 't-2', commandId: COMMAND_ID_2 }),
    ];
    expect(waiting.timeline.items.filter((item) => item.kind === 'user-message')).toHaveLength(1);
    expect(foldTimeline(waiting, events).timeline.items).toContainEqual(
      expect.objectContaining({
        commandId: COMMAND_ID_2,
        authorId: COMMAND_ID,
        text: 'After',
        attachments,
      }),
    );
  });

  it('discards a cancelled prompt before pairing the next legacy turn', () => {
    const timeline = buildTimeline([
      ...preamble,
      makeEvent(7, 'user.message', { commandId: COMMAND_ID_2, text: 'Skip this' }),
      makeEvent(8, 'prompt.cancelled', { commandId: COMMAND_ID_2, reason: 'user' }),
      makeEvent(9, 'turn.completed', { turnId: 't-1', stopReason: 'end_turn' }),
      makeEvent(10, 'turn.started', { turnId: 't-2' }),
    ]);
    expect(timeline.items.filter((item) => item.kind === 'user-message')).toMatchObject([
      { commandId: COMMAND_ID },
    ]);
  });

  it('shows agent errors', () => {
    const timeline = buildTimeline([
      ...preamble,
      makeEvent(7, 'agent.error', {
        turnId: 't-1',
        message: 'Clone failed: repository not found',
        code: 'clone_failed',
        fatal: true,
      }),
      makeEvent(8, 'agent.error', { turnId: null, message: 'Hiccup', fatal: false }),
    ]);
    expect(timeline.items.slice(-2)).toMatchObject([
      {
        kind: 'error',
        message: 'Clone failed: repository not found',
        code: 'clone_failed',
        fatal: true,
      },
      { kind: 'error', message: 'Hiccup', code: null, fatal: false },
    ]);
  });

  it('ends with a stopped banner after detach', () => {
    const timeline = buildTimeline([
      ...preamble,
      makeEvent(7, 'turn.completed', { turnId: 't-1', stopReason: 'cancelled' }),
      makeEvent(8, 'session.detached', { reason: 'stop_requested' }),
      makeEvent(9, 'session.stopped', { reason: 'user' }),
    ]);
    expect(timeline.items.slice(-2)).toMatchObject([
      { kind: 'note', text: 'Runner detached', detail: 'stop_requested' },
      {
        kind: 'terminal',
        status: 'stopped',
        reason: 'user',
        message: null,
        exitCode: null,
        oomKilled: false,
      },
    ]);
    expect(timeline.status).toBe('stopped');
    expect(timeline.terminal).toBe(timeline.items.at(-1));
  });

  it('ends a running turn with a crash banner (OOM)', () => {
    const timeline = buildTimeline([
      ...preamble,
      makeEvent(7, 'assistant.delta', { turnId: 't-1', messageId: 'm-1', text: 'Work' }),
      makeEvent(8, 'session.crashed', {
        reason: 'oom_killed',
        exitCode: 137,
        oomKilled: true,
        message: 'Sandbox container was killed: out of memory',
      }),
    ]);
    expect(timeline.status).toBe('crashed');
    expect(timeline.activeTurnId).toBeNull();
    expect(timeline.items.at(-2)).toMatchObject({ kind: 'assistant-message', streaming: false });
    expect(timeline.terminal).toMatchObject({
      kind: 'terminal',
      status: 'crashed',
      reason: 'oom_killed',
      exitCode: 137,
      oomKilled: true,
      message: 'Sandbox container was killed: out of memory',
    });
  });

  it('shows a failed banner and keeps only the first terminal event', () => {
    const timeline = buildTimeline([
      created,
      makeEvent(2, 'session.failed', {
        reason: 'provision_failed',
        message: 'No such image: orch-sandbox:local',
      }),
      makeEvent(3, 'session.stopped', { reason: 'deleted' }),
    ]);
    expect(timeline.status).toBe('failed');
    expect(kinds(timeline.items)).toEqual(['note', 'terminal']);
    expect(timeline.terminal).toMatchObject({
      status: 'failed',
      reason: 'provision_failed',
      message: 'No such image: orch-sandbox:local',
      exitCode: null,
      oomKilled: false,
    });
  });

  it('gives the same result for shuffled and duplicated input', () => {
    const events = [
      ...preamble,
      makeEvent(7, 'assistant.delta', { turnId: 't-1', messageId: 'm-1', text: 'one ' }),
      makeEvent(8, 'assistant.delta', { turnId: 't-1', messageId: 'm-1', text: 'two ' }),
      makeEvent(9, 'assistant.delta', { turnId: 't-1', messageId: 'm-1', text: 'three' }),
    ];
    const expected = buildTimeline(events);
    const messy = [events[8]!, events[6]!, ...events, events[7]!, events[6]!].reverse();
    const timeline = buildTimeline(messy);
    expect(timeline).toEqual(expected);
    expect(timeline.items.at(-1)).toMatchObject({ text: 'one two three' });
  });

  it('does not mutate its input', () => {
    const events = [...preamble];
    const snapshot = structuredClone(events);
    buildTimeline(events.reverse());
    expect(events.reverse()).toEqual(snapshot);
  });
});
