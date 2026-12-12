import { describe, expect, it } from 'vitest';
import { makeEvent } from '../../../../test/fixtures';
import { buildTimeline } from './fold';
import type { TimelineItem } from './items';
import { isEmptyItem, isTurnStep, turnFolds } from './turn-fold';

const SANDBOX_ID = '00000003-0000-4000-8000-000000000001';
const COMMAND_ID = '00000004-0000-4000-8000-000000000001';

/** A rich log: a completed turn with steps, then a running one. */
const events = [
  makeEvent(1, 'session.created', {
    name: 'x',
    repoUrl: null,
    driver: 'fake',
    sandboxId: SANDBOX_ID,
  }),
  makeEvent(2, 'user.message', { commandId: COMMAND_ID, text: 'Go' }),
  makeEvent(3, 'turn.started', { turnId: 't-1' }),
  makeEvent(4, 'reasoning.delta', { turnId: 't-1', messageId: 'r-1', text: 'Hmm' }),
  makeEvent(5, 'assistant.delta', { turnId: 't-1', messageId: 'm-1', text: 'Je regarde.' }),
  makeEvent(6, 'tool.call', {
    turnId: 't-1',
    toolCallId: 'c-1',
    name: 'Bash',
    title: 'ls',
    kind: 'execute',
    input: {},
    command: 'ls',
  }),
  makeEvent(7, 'plan.updated', {
    turnId: 't-1',
    planId: 'plan',
    entries: [{ content: 'Build', status: 'completed', priority: null }],
    explanation: null,
  }),
  makeEvent(8, 'agent.error', { turnId: 't-1', message: 'Retrying', fatal: false }),
  makeEvent(9, 'assistant.delta', { turnId: 't-1', messageId: 'm-2', text: 'Fini.' }),
  makeEvent(10, 'files.changed', {
    turnId: 't-1',
    files: [],
    totalFiles: 1,
    linesAdded: 1,
    linesRemoved: 0,
  }),
  makeEvent(11, 'turn.completed', { turnId: 't-1', stopReason: 'end_turn' }),
  makeEvent(12, 'turn.started', { turnId: 't-2' }),
  makeEvent(13, 'assistant.delta', { turnId: 't-2', messageId: 'm-1', text: 'Encore.' }),
];

/**
 * The items of a kind, by key.
 *
 * @param items - Items.
 * @returns Kind and key of each.
 */
function find(items: readonly TimelineItem[], key: string): TimelineItem {
  const item = items.find((candidate) => candidate.key === key);
  if (item === undefined) throw new Error(`No item ${key}`);
  return item;
}

describe('turn fold', () => {
  const { items } = buildTimeline(events);

  it('folds only completed turns, counting their steps', () => {
    expect([...turnFolds(items)]).toEqual([['t-1', { finalMessageKey: 'e9', steps: 3 }]]);
  });

  it.each([
    ['e4', 'reasoning', true],
    ['e5', 'an intermediate message', true],
    ['e6', 'a tool group', true],
    ['e7', 'the plan', false],
    ['e8', 'an error', false],
    ['e9', 'the last message', false],
    ['e10', 'the files changed', false],
    ['e2', 'the prompt', false],
  ])('%s (%s) is a step: %s', (key, _name, expected) => {
    expect(isTurnStep(find(items, key), 'e9')).toBe(expected);
  });

  it('treats permission requests and lone tool calls as steps', () => {
    const base = { key: 'k', seq: 1, ts: '2026-12-10T22:00:00.000Z', turnId: 't' };
    expect(
      isTurnStep(
        {
          ...base,
          kind: 'permission',
          requestId: 'p',
          toolCallId: null,
          title: 'x',
          description: null,
          options: [],
          state: 'resolved',
          resolution: null,
        },
        null,
      ),
    ).toBe(true);
  });

  it('finds no fold in a log without rich data', () => {
    expect(turnFolds(buildTimeline(events.slice(0, 5)).items).size).toBe(0);
  });

  it('skips the heads of running turns', () => {
    expect(items.filter(isEmptyItem).map((item) => item.key)).toEqual(['e12']);
  });
});
