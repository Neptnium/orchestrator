import { planProgress, runningTasks } from '@app/protocol';
import { describe, expect, it } from 'vitest';
import { buildTimeline } from '../../../../../src/features/session/timeline/fold';
import type { TimelineItem } from '../../../../../src/features/session/timeline/items';
import { toolLabel } from '../../../../../src/features/session/timeline/labels';
import { turnFolds } from '../../../../../src/features/session/timeline/turn-fold';
import { FIXTURE_NOW, sessionEvents, workerBySlug } from '../../index';

/**
 * The items of a kind.
 *
 * @param items - Timeline items.
 * @param kind - Item kind.
 * @returns The matching items.
 */
function ofKind<K extends TimelineItem['kind']>(
  items: readonly TimelineItem[],
  kind: K,
): Extract<TimelineItem, { kind: K }>[] {
  return items.filter((item): item is Extract<TimelineItem, { kind: K }> => item.kind === kind);
}

describe('V2 rich-timeline fixtures', () => {
  it('santa-badge: a folded turn, then a running one with plan, calls and a task', () => {
    const events = sessionEvents(workerBySlug('santa-badge'));
    const timeline = buildTimeline(events);
    expect(timeline.rich).toBe(true);
    expect(timeline.status).toBe('running');
    expect(timeline.activeTurnId).toBe('turn-2');

    const plans = ofKind(timeline.items, 'plan');
    expect(plans.map((plan) => planProgress(plan.entries))).toEqual([
      { done: 3, total: 3 },
      { done: 2, total: 5 },
    ]);
    // The finished turn's plan ended; the running turn's plan keeps its step in progress.
    expect(plans.map((plan) => plan.ended)).toEqual([true, false]);

    const groups = ofKind(timeline.items, 'tool-group');
    expect(groups.map((group) => group.calls.map(toolLabel))).toEqual([
      [
        'Ran python3 sim/capture.py --traces 5000 --out traces.npz',
        'Wrote cpa.py',
        'Run the CPA attack',
      ],
      [
        'Ran python3 tools/shrink.py traces.npz --dtype float16',
        'Read challenge.toml',
        'Wrote challenge.toml',
        'Start the badge simulator',
      ],
      ['Running python3 solve/cpa.py traces.npz --traces 3200'],
    ]);
    // The edit's placeholder title was replaced by its tool.updated.
    expect(groups[1]?.calls[2]?.title).toBe('Edit iot_hard_santa-badge_cpa/challenge.toml');
    expect(groups[1]?.calls[0]?.output?.split('\n').length).toBe(30);

    expect([...turnFolds(timeline.items)]).toEqual([
      ['turn-1', { finalMessageKey: expect.any(String) as string, steps: 2 }],
    ]);
    expect(ofKind(timeline.items, 'files-changed').map((item) => item.totalFiles)).toEqual([3]);

    expect(timeline.tasks).toEqual(runningTasks(events));
    expect(timeline.tasks.map((task) => [task.title, task.summary])).toEqual([
      ['Badge simulator on port 1337', '3 clients connectés'],
    ]);
    // Nine minutes before the samples' "now", as in the mockup's strip.
    expect(Date.parse(FIXTURE_NOW) - Date.parse(timeline.tasks[0]?.startedAt ?? '')).toBe(
      9 * 60_000,
    );
  });

  it('christmas-bauble: one finished turn of 52s with the mockup’s steps and files', () => {
    const timeline = buildTimeline(sessionEvents(workerBySlug('christmas-bauble')));
    expect(timeline.status).toBe('ready');
    const [head] = ofKind(timeline.items, 'turn');
    expect(Date.parse(head?.endedAt ?? '') - Date.parse(head?.startedAt ?? '')).toBe(52_000);
    expect(ofKind(timeline.items, 'tool-group').map((group) => group.calls.map(toolLabel))).toEqual(
      [['Listed sessions', 'Wrote r5.md'], ['Ran sp']],
    );
    expect(ofKind(timeline.items, 'files-changed')[0]?.files.map((file) => file.added)).toEqual([
      3, 1, 2,
    ]);
    expect(timeline.tasks).toEqual([]);
  });

  it('speed-trap: a turn cancelled with its plan at 1/3 and a command awaiting permission', () => {
    const timeline = buildTimeline(sessionEvents(workerBySlug('speed-trap')));
    expect(timeline.rich).toBe(true);
    expect(timeline.status).toBe('ready');
    expect(timeline.activeTurnId).toBeNull();
    const [head] = ofKind(timeline.items, 'turn');
    expect(head?.stopReason).toBe('cancelled');
    const [plan] = ofKind(timeline.items, 'plan');
    expect(planProgress(plan?.entries ?? [])).toEqual({ done: 1, total: 3 });
    // The plan stays as the agent last sent it: its second step in progress.
    expect(plan?.entries.map((entry) => entry.status)).toEqual([
      'completed',
      'in_progress',
      'pending',
    ]);
    // Its turn ended, so the chat draws that step as not finished.
    expect(plan?.ended).toBe(true);
    expect(ofKind(timeline.items, 'tool-group').map((group) => group.calls.map(toolLabel))).toEqual(
      [['Blur the plate'], ['Ran python3 tools/gzctf.py check osint_multi_speed-trap_qr']],
    );
    expect(ofKind(timeline.items, 'permission').map((item) => item.resolution?.source)).toEqual([
      'cancelled',
    ]);
    expect(timeline.tasks).toEqual([]);
  });
});
