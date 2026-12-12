import type { PromptSourceKind, SessionEvent } from '@app/protocol';
import { useState } from 'react';
import {
  useShellExtensions,
  type ChatBlock,
  type ChatRow,
  type ChatToolCall,
} from '../../../shell/extensions';
import type { BlockItem, TimelineItem } from './items';

/*
 * The chat blocks other features register (`ShellExtensions.chatBlocks`):
 * prompts they draw instead of the user's bubble, rows they derive from the
 * events, and labels of the tool calls they know. The timeline asks them
 * here; it knows nothing of what they draw.
 */

/** No block registered. */
const NO_BLOCKS: readonly ChatBlock[] = [];

/** No row. */
const NO_ITEMS: readonly BlockItem[] = [];

/**
 * The registered chat blocks.
 *
 * @returns The blocks, in registration order.
 */
export function useChatBlocks(): readonly ChatBlock[] {
  return useShellExtensions().chatBlocks ?? NO_BLOCKS;
}

/**
 * Finds the block that draws the prompts of a source.
 *
 * @param blocks - The registered blocks.
 * @param kind - The prompt's source kind.
 * @returns The first block that claims it and has a `Prompt`, or undefined.
 */
export function promptBlockFor(
  blocks: readonly ChatBlock[],
  kind: PromptSourceKind,
): ChatBlock | undefined {
  return blocks.find(
    (block) => block.Prompt !== undefined && (block.promptSources ?? []).includes(kind),
  );
}

/**
 * Finds the block that draws a block item.
 *
 * @param blocks - The registered blocks.
 * @param blockId - The item's block id.
 * @returns The block, or undefined when none has that id.
 */
export function rowBlockFor(blocks: readonly ChatBlock[], blockId: string): ChatBlock | undefined {
  return blocks.find((block) => block.id === blockId);
}

/**
 * Tells whether two rows draw the same thing (their data are compared as
 * JSON, which `ChatRow.data` is).
 *
 * @param a - A row.
 * @param b - Another row.
 * @returns True when key, position, turn and data are equal.
 */
function sameRow(a: ChatRow, b: ChatRow): boolean {
  return (
    a.key === b.key &&
    a.seq === b.seq &&
    a.ts === b.ts &&
    a.turnId === b.turnId &&
    JSON.stringify(a.data) === JSON.stringify(b.data)
  );
}

/**
 * Builds the items of every block's rows, reusing the previous item of a row
 * that did not change (its memoized chat row is then not redrawn).
 *
 * @param blocks - The registered blocks.
 * @param events - The session's events, in seq order.
 * @param previous - Items of the previous call, by key.
 * @returns The items, sorted by seq.
 */
export function blockItems(
  blocks: readonly ChatBlock[],
  events: readonly SessionEvent[],
  previous: ReadonlyMap<string, BlockItem> = new Map(),
): readonly BlockItem[] {
  const items: BlockItem[] = [];
  for (const block of blocks) {
    if (block.rows === undefined || block.Row === undefined) continue;
    for (const row of block.rows(events)) {
      const key = `block:${block.id}:${row.key}`;
      const old = previous.get(key);
      items.push(
        old !== undefined && sameRow(old.row, row)
          ? old
          : {
              key,
              seq: row.seq,
              ts: row.ts,
              kind: 'block',
              blockId: block.id,
              turnId: row.turnId,
              row,
            },
      );
    }
  }
  if (items.length === 0) return NO_ITEMS;
  return items.sort((a, b) => a.seq - b.seq);
}

/**
 * The rows the registered blocks derive from a session's events, as
 * timeline items. A row whose data did not change keeps its item.
 *
 * @remarks
 * The previous result is kept in state and replaced during render when the
 * events change, like `useTimeline`.
 *
 * @param events - The session's events, in seq order.
 * @returns The items, sorted by seq.
 */
export function useBlockItems(events: readonly SessionEvent[]): readonly BlockItem[] {
  const blocks = useChatBlocks();
  const [built, setBuilt] = useState(() => ({
    events,
    blocks,
    items: blockItems(blocks, events),
  }));
  if (built.events === events && built.blocks === blocks) return built.items;
  const previous = new Map(built.items.map((item) => [item.key, item]));
  const items = blockItems(blocks, events, previous);
  setBuilt({ events, blocks, items });
  return items;
}

/**
 * Places block items among the fold's items: each before the first item
 * whose seq is higher, so a row follows what happened before its event.
 *
 * @param items - The fold's items, in display order.
 * @param blocks - Block items, sorted by seq.
 * @returns The merged list; `items` itself when there is no block item.
 */
export function withBlockItems(
  items: readonly TimelineItem[],
  blocks: readonly BlockItem[],
): readonly TimelineItem[] {
  if (blocks.length === 0) return items;
  const merged: TimelineItem[] = [];
  const pending = [...blocks];
  for (const item of items) {
    while (pending[0] !== undefined && pending[0].seq < item.seq) {
      merged.push(pending[0]);
      pending.shift();
    }
    merged.push(item);
  }
  merged.push(...pending);
  return merged;
}

/**
 * The label a registered block gives a tool call, or null when no block
 * knows it.
 *
 * @remarks
 * Every block's hook is called on each render, in the same order: the
 * registered blocks never change while the app runs.
 *
 * @param sessionId - Session of the call.
 * @param call - The call.
 * @returns The first block's label, or null.
 */
export function useBlockToolLabel(sessionId: string, call: ChatToolCall): string | null {
  let label: string | null = null;
  for (const block of useChatBlocks()) {
    const found = block.useToolLabel?.(sessionId, call) ?? null;
    label ??= found;
  }
  return label;
}
