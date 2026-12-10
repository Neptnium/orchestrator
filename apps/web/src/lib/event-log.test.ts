import { describe, expect, it } from 'vitest';
import { makeEvent } from '../../test/fixtures';
import { mergeEvents, normalizeEvents } from './event-log';

/**
 * Builds a list of `turn.started` events with the given seqs.
 *
 * @param seqs - Sequence numbers.
 * @returns The events.
 */
function events(...seqs: number[]) {
  return seqs.map((seq) => makeEvent(seq, 'turn.started', { turnId: `t-${seq}` }));
}

/**
 * Lists the seqs of events.
 *
 * @param list - Events.
 * @returns Their seqs.
 */
function seqs(list: readonly { seq: number }[]) {
  return list.map((event) => event.seq);
}

describe('mergeEvents', () => {
  it('appends events that follow the last known seq', () => {
    expect(seqs(mergeEvents(events(1, 2), events(3, 4)))).toEqual([1, 2, 3, 4]);
  });

  it('returns the same list when nothing is new', () => {
    const existing = events(1, 2, 3);
    expect(mergeEvents(existing, [])).toBe(existing);
    expect(mergeEvents(existing, events(2, 3))).toBe(existing);
  });

  it('drops duplicates and sorts out-of-order batches', () => {
    expect(seqs(mergeEvents(events(1, 2, 5), events(4, 2, 3, 6, 6)))).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it('keeps the first copy of a seq', () => {
    const [first] = events(1);
    const other = makeEvent(1, 'turn.started', { turnId: 'other' });
    expect(mergeEvents([first!], [other])[0]).toBe(first);
  });

  it('does not mutate its inputs', () => {
    const existing = events(1, 3);
    const incoming = events(2);
    mergeEvents(existing, incoming);
    expect(seqs(existing)).toEqual([1, 3]);
    expect(seqs(incoming)).toEqual([2]);
  });
});

describe('normalizeEvents', () => {
  it('sorts and dedupes', () => {
    expect(seqs(normalizeEvents(events(3, 1, 2, 1)))).toEqual([1, 2, 3]);
  });
});
