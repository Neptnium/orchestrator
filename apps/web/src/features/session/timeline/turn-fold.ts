import type { TimelineItem } from './items';

/*
 * The "Worked for 52s" fold of a completed turn (rich timelines): which items
 * are steps (hidden while the turn is folded) and which stay visible. Pure,
 * so the rule is unit tested apart from the view.
 */

/** A completed turn, as the chat folds it. */
export interface TurnFold {
  /** Key of the turn's last assistant message, which stays visible. */
  finalMessageKey: string | null;
  /** Items hidden while the turn is folded. */
  steps: number;
}

/**
 * Tells whether an item is a step of its turn: tool calls, reasoning,
 * permission requests and every assistant message but the last. Plans,
 * errors, the files changed and the last message stay visible.
 *
 * @param item - A timeline item.
 * @param finalMessageKey - Key of the turn's last assistant message.
 * @returns True for a step.
 */
export function isTurnStep(item: TimelineItem, finalMessageKey: string | null): boolean {
  switch (item.kind) {
    case 'tool-call':
    case 'tool-group':
    case 'reasoning':
    case 'permission':
      return true;
    case 'assistant-message':
      return item.key !== finalMessageKey;
    default:
      return false;
  }
}

/**
 * Finds the completed turns of a timeline and counts their steps.
 *
 * @param items - Timeline items.
 * @returns The folds, by turn id; only turns with a completed head.
 */
export function turnFolds(items: readonly TimelineItem[]): Map<string, TurnFold> {
  const folds = new Map<string, TurnFold>();
  for (const item of items) {
    if (item.kind === 'turn' && item.endedAt !== null) {
      folds.set(item.turnId, { finalMessageKey: item.finalMessageKey, steps: 0 });
    }
  }
  if (folds.size === 0) return folds;
  for (const item of items) {
    const turnId = 'turnId' in item ? item.turnId : null;
    const fold = turnId === null ? undefined : folds.get(turnId);
    if (fold !== undefined && isTurnStep(item, fold.finalMessageKey)) fold.steps += 1;
  }
  return folds;
}

/**
 * Tells whether an item draws nothing: the head of a turn that has not
 * completed, or a plan the agent removed.
 *
 * @param item - A timeline item.
 * @returns True when the chat skips it.
 */
export function isEmptyItem(item: TimelineItem): boolean {
  return (
    (item.kind === 'turn' && item.endedAt === null) ||
    (item.kind === 'plan' && item.entries.length === 0)
  );
}
