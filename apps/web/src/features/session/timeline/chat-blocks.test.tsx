// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render } from '../../../../test/dom';
import { makeEvent } from '../../../../test/fixtures';
import {
  ShellExtensionsContext,
  NO_EXTENSIONS,
  type ChatBlock,
  type ChatPromptProps,
  type ChatRowProps,
} from '../../../shell/extensions';
import { blockItems, promptBlockFor, withBlockItems } from './chat-blocks';
import type { TimelineItem, UserMessageItem } from './items';
import { TimelineRow } from './TimelineRow';

afterEach(cleanup);

/** A prompt block that says who sent the prompt. */
function SourcePrompt({ text, source }: ChatPromptProps) {
  return (
    <p>
      {source.kind}: {text}
    </p>
  );
}

/** A row block that prints its data. */
function DataRow({ row }: ChatRowProps) {
  return <p>row {JSON.stringify(row.data)}</p>;
}

const block: ChatBlock = {
  id: 'test',
  promptSources: ['orchestrator'],
  Prompt: SourcePrompt,
  rows: (events) =>
    events
      .filter((event) => event.type === 'turn.started')
      .map((event) => ({
        key: `row-${String(event.seq)}`,
        seq: event.seq,
        ts: event.ts,
        turnId: null,
        data: { seq: event.seq },
      })),
  Row: DataRow,
};

/**
 * A timeline item of a given kind and seq (only the fields the merge reads).
 *
 * @param seq - Its seq.
 * @returns The item.
 */
function noteAt(seq: number): TimelineItem {
  return {
    key: `e${String(seq)}`,
    seq,
    ts: '2026-12-10T22:00:00.000Z',
    kind: 'note',
    noteKind: 'created',
    text: 'note',
    detail: null,
  };
}

describe('withBlockItems', () => {
  const events = [
    makeEvent(1, 'turn.started', { turnId: 't1' }),
    makeEvent(2, 'turn.started', { turnId: 't2' }),
  ];
  const rows = blockItems([block], events);

  it('places each row before the first item of a higher seq', () => {
    const items = [noteAt(1), noteAt(3), noteAt(9)];
    const blocks = blockItems(
      [block],
      [events[0]!, makeEvent(5, 'turn.started', { turnId: 't2' })],
    );
    expect(withBlockItems(items, blocks).map((item) => item.key)).toEqual([
      'e1',
      'block:test:row-1',
      'e3',
      'block:test:row-5',
      'e9',
    ]);
  });

  it('keeps the list itself without rows, and appends rows after the last item', () => {
    const items = [noteAt(1)];
    expect(withBlockItems(items, [])).toBe(items);
    expect(withBlockItems([], rows).map((item) => item.key)).toEqual([
      'block:test:row-1',
      'block:test:row-2',
    ]);
  });

  it('keeps the item of a row that did not change', () => {
    const previous = new Map(rows.map((item) => [item.key, item]));
    const again = blockItems([block], events, previous);
    expect(again[0]).toBe(rows[0]);
    const moved = blockItems(
      [block],
      [{ ...events[0]!, ts: '2026-12-11T00:00:00.000Z' }],
      previous,
    );
    expect(moved[0]).not.toBe(rows[0]);
  });

  it('asks no block without a row view', () => {
    const { Row: _row, ...headless } = block;
    expect(blockItems([headless], events)).toEqual([]);
  });
});

describe('prompts with a source', () => {
  const prompt: UserMessageItem = {
    key: 'e5',
    seq: 5,
    ts: '2026-12-10T22:00:00.000Z',
    kind: 'user-message',
    commandId: '00000004-0000-4000-8000-000000000001',
    text: 'Corrige la PR #95.',
    source: { kind: 'orchestrator', sessionId: '00000002-0000-4000-8000-000000000300' },
  };

  it('finds the block that claims a source', () => {
    expect(promptBlockFor([block], 'orchestrator')).toBe(block);
    expect(promptBlockFor([block], 'ci_failure')).toBeUndefined();
  });

  it('uses a source block when registered and gives fallback bubbles the right accessible labels', () => {
    const unclaimed: UserMessageItem = {
      ...prompt,
      key: 'e6',
      text: 'CI rouge.',
      source: {
        kind: 'ci_failure',
        pullRequestNumber: 95,
        headCommit: '065ae1e',
        attempt: 1,
        checks: ['test'],
      },
    };
    const { container } = render(
      <ShellExtensionsContext value={{ ...NO_EXTENSIONS, chatBlocks: [block] }}>
        <TimelineRow sessionId="s" item={prompt} />
        <TimelineRow sessionId="s" item={unclaimed} />
        <TimelineRow sessionId="s" item={{ ...prompt, key: 'e7', source: undefined }} />
      </ShellExtensionsContext>,
    );
    expect(container.textContent).toContain('orchestrator: Corrige la PR #95.');
    expect(container.querySelector('article[aria-label="System prompt"]')?.textContent).toContain(
      'CI rouge.',
    );
    expect(container.querySelector('article[aria-label="Your message"]')?.textContent).toContain(
      'Corrige la PR #95.',
    );
  });

  it('uses an attributed system bubble when no source block is registered', () => {
    const { container } = render(<TimelineRow sessionId="s" item={prompt} />);
    const message = container.querySelector('article[aria-label="System prompt"]');
    expect(message?.textContent).toContain('Corrige la PR #95.');
    expect(message?.textContent).not.toContain('You:');
  });

  it("draws a block's row, and nothing once the block is gone", () => {
    const [row] = blockItems([block], [makeEvent(1, 'turn.started', { turnId: 't' })]);
    const { container } = render(
      <ShellExtensionsContext value={{ ...NO_EXTENSIONS, chatBlocks: [block] }}>
        <TimelineRow sessionId="s" item={row!} />
      </ShellExtensionsContext>,
    );
    expect(container.textContent).toBe('row {"seq":1}');
    cleanup();
    const empty = render(<TimelineRow sessionId="s" item={row!} />);
    expect(empty.container.textContent).toBe('');
  });
});
