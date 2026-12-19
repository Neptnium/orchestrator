import { describe, expect, it } from 'vitest';
import { type EventBody, parseSessionEvent, queuedPrompts, type SessionEvent } from './index.js';

const A = '0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2e5a';
const B = '0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2e5b';
const C = '0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2e5c';

/**
 * Numbers event bodies from seq 1.
 *
 * @param bodies - Event bodies.
 * @returns Numbered events.
 */
function log(...bodies: EventBody[]): SessionEvent[] {
  return bodies.map((body, index) => ({
    ...body,
    seq: index + 1,
    ts: `2026-12-10T22:00:0${String(index)}.000Z`,
  }));
}

const message = (commandId: string, text = commandId.slice(-1)): EventBody => ({
  type: 'user.message',
  payload: { commandId, text },
});
const started = (commandId?: string): EventBody => ({
  type: 'turn.started',
  payload: commandId === undefined ? { turnId: 't' } : { turnId: `turn-${commandId}`, commandId },
});
const cancelled = (commandId: string): EventBody => ({
  type: 'prompt.cancelled',
  payload: { commandId, reason: 'user' },
});
const texts = (events: SessionEvent[]) => queuedPrompts(events).map((prompt) => prompt.text);

describe('queuedPrompts', () => {
  it('queues prompts in order, with their event position and attachments', () => {
    const events = log(message(A), {
      type: 'user.message',
      payload: {
        commandId: B,
        text: 'b',
        attachments: [{ id: C, name: 'x.png', mediaType: 'image/png', size: 3 }],
      },
    });
    expect(queuedPrompts(events)).toEqual([
      {
        commandId: A,
        text: 'a',
        attachments: [],
        source: null,
        seq: 1,
        ts: '2026-12-10T22:00:00.000Z',
      },
      {
        commandId: B,
        text: 'b',
        attachments: [{ id: C, name: 'x.png', mediaType: 'image/png', size: 3 }],
        source: null,
        seq: 2,
        ts: '2026-12-10T22:00:01.000Z',
      },
    ]);
  });

  it('keeps the source of a prompt the user did not type', () => {
    const source = {
      kind: 'ci_failure' as const,
      pullRequestNumber: 95,
      headCommit: '7fd1a60b01f91b314f59955a4e4d4e80d8edf11d',
      attempt: 1,
      checks: ['build'],
    };
    const events = log(message(A), {
      type: 'user.message',
      payload: { commandId: B, text: 'Fix the build', source },
    });
    expect(queuedPrompts(events).map((prompt) => prompt.source)).toEqual([null, source]);
  });

  it('replays edits, order, and cancellations without replacing the original message', () => {
    const attachments = [{ id: B, name: 'edited.txt', mediaType: 'text/plain', size: 3 }];
    const events = log(
      { type: 'user.message', payload: { commandId: A, authorId: C, text: 'original' } },
      message(B),
      {
        type: 'prompt.edited',
        payload: { commandId: C, promptCommandId: A, actorId: C, text: 'updated', attachments },
      },
      {
        type: 'prompts.reordered',
        payload: { commandId: C, actorId: B, promptCommandIds: [B, A] },
      },
    );
    const persisted = JSON.parse(JSON.stringify(events)) as unknown[];
    expect(queuedPrompts(persisted.map(parseSessionEvent))).toMatchObject([
      { commandId: B, text: 'b' },
      { commandId: A, authorId: C, text: 'updated', attachments, seq: 1 },
    ]);
    expect(events[0]?.payload).toMatchObject({ text: 'original' });
    expect(texts([...events, ...log(cancelled(A))])).toEqual(['b']);
    expect(texts([...events, ...log(started())])).toEqual(['updated']);
  });

  it('removes the prompt a turn names', () => {
    expect(texts(log(message(A), message(B), message(C), started(B)))).toEqual(['a', 'c']);
  });

  it('removes the oldest prompt for a turn without commandId (older logs)', () => {
    expect(texts(log(message(A), message(B), started()))).toEqual(['b']);
    expect(texts(log(started(), message(A)))).toEqual(['a']);
  });

  it('removes cancelled prompts', () => {
    expect(texts(log(message(A), message(B), cancelled(A)))).toEqual(['b']);
    expect(texts(log(message(A), cancelled(C)))).toEqual(['a']);
  });

  it('empties the queue when the session is detached or ends', () => {
    const ends: EventBody[] = [
      { type: 'session.detached', payload: { reason: 'stop_requested' } },
      { type: 'session.stopped', payload: { reason: 'user' } },
      {
        type: 'session.crashed',
        payload: { reason: 'oom_killed', exitCode: 137, oomKilled: true, message: 'm' },
      },
      { type: 'session.failed', payload: { reason: 'runner_timeout', message: 'm' } },
    ];
    for (const end of ends) expect(texts(log(message(A), end))).toEqual([]);
  });

  it('ignores other events', () => {
    expect(
      texts(
        log(message(A), {
          type: 'assistant.delta',
          payload: { turnId: 't', messageId: 'm', text: 'x' },
        }),
      ),
    ).toEqual(['a']);
  });
});
