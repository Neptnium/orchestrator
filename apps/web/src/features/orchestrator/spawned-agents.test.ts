import { BOARD_STATE_INFO, type SessionSummary } from '@app/protocol';
import { describe, expect, it } from 'vitest';
import {
  FAILED_WORKER_ID,
  REMOVED_WORKER_ID,
  failedWorkerSession,
  messagedWorkerSession,
  orchestratorSession,
} from '../../../test/fixtures/v2/orchestrator/data';
import { archivedWorkers, workerBySlug } from '../../../test/fixtures/v2/shared/sessions';
import {
  spawnGroupOf,
  spawnedGlyph,
  spawnedLabel,
  spawnedRowView,
  spawnRows,
} from './spawned-agents';

describe('spawnRows', () => {
  it('gives one row per spawn group, at its first worker.spawned', () => {
    const rows = spawnRows(orchestratorSession.events);
    expect(rows.map((row) => row.turnId)).toEqual(['turn-1', 'turn-4']);
    for (const row of rows) {
      const event = orchestratorSession.events.find((candidate) => candidate.seq === row.seq);
      expect(event?.type).toBe('worker.spawned');
      expect(row.key).toBe(`spawn-${String(row.seq)}`);
      expect(row.ts).toBe(event?.ts);
    }
    const [first, second] = rows.map((row) => spawnGroupOf(row.data));
    // Tool calls and results between the workers do not split a group.
    expect(first?.workers.map((worker) => worker.workerSessionId)).toEqual([
      workerBySlug('toy-debug-port').summary.id,
      workerBySlug('gift-wrap').summary.id,
      REMOVED_WORKER_ID,
      FAILED_WORKER_ID,
    ]);
    expect(second?.workers.map((worker) => worker.title)).toEqual([
      "OSINT multi : traînées d'étoiles, durée et latitude (star-trails)",
      'Forensics medium : reflet dans la boule de Noël (christmas-bauble)',
      "OSINT easy : footing de l'elfe en GPX (elf-run)",
    ]);
    // Plain data: the chat compares rows by value.
    expect(JSON.parse(JSON.stringify(rows))).toEqual(rows);
  });

  it('gives no row for a log without spawned workers', () => {
    expect(spawnRows(messagedWorkerSession.events)).toEqual([]);
    expect(spawnRows([])).toEqual([]);
  });
});

describe('spawnGroupOf', () => {
  it('refuses data that is not a group', () => {
    expect(spawnGroupOf(null)).toBeNull();
    expect(spawnGroupOf('group')).toBeNull();
    expect(spawnGroupOf({ workers: [] })).toBeNull();
  });
});

describe('spawnedLabel', () => {
  it('counts the agents', () => {
    expect(spawnedLabel(1)).toBe('Spawned 1 agent');
    expect(spawnedLabel(4)).toBe('Spawned 4 agents');
  });
});

describe('spawnedGlyph', () => {
  it.each([
    ['working', 'spinner'],
    ['checks_running', 'spinner'],
    ['fixing_ci', 'spinner'],
    ['needs_input', 'message'],
    ['approved', 'check'],
    ['merged', 'check'],
    ['awaiting_review', 'dot'],
    ['changes_requested', 'dot'],
    ['failed', 'cross'],
    ['checks_failed', 'cross'],
    ['idle', 'idle'],
    ['stopped', 'idle'],
  ] as const)('draws %s with the %s', (state, glyph) => {
    expect(spawnedGlyph(BOARD_STATE_INFO[state])).toBe(glyph);
  });
});

describe('spawnedRowView', () => {
  const [group] = spawnRows(orchestratorSession.events).map((row) => spawnGroupOf(row.data));
  const [waiting, archived, removed, failed] = group?.workers ?? [];

  it("shows a listed worker's state now, as its board card", () => {
    const { summary } = workerBySlug('elf-run');
    const worker = { ...waiting!, workerSessionId: summary.id, title: 'old title' };
    expect(spawnedRowView(worker, summary)).toEqual({
      title: "OSINT easy : footing de l'elfe en GPX (elf-run)",
      state: 'Working',
      hue: 'blue',
      glyph: 'spinner',
      linked: true,
    });
    const star = workerBySlug('star-trails').summary;
    expect(spawnedRowView(worker, star)).toMatchObject({
      state: 'Awaiting review',
      hue: 'orange',
      glyph: 'dot',
    });
  });

  it('says Archived, or Removed after a 404, and links only to a session that exists', () => {
    const giftWrap: SessionSummary = archivedWorkers[0]!.summary;
    expect(spawnedRowView(archived!, giftWrap)).toMatchObject({
      state: 'Archived',
      hue: 'idle',
      glyph: 'idle',
      linked: true,
    });
    expect(spawnedRowView(removed!, null)).toEqual({
      title: "Crypto easy : calendrier de l'Avent chiffré (advent-cipher)",
      state: 'Removed',
      hue: 'idle',
      glyph: 'idle',
      linked: false,
    });
  });

  it('says Failed in red for a worker whose start failed', () => {
    const { sandbox: _sandbox, ...summary } = failedWorkerSession.detail;
    expect(spawnedRowView(failed!, summary)).toEqual({
      title: 'Crypto medium : coffre-fort du traîneau (sleigh-vault)',
      state: 'Failed',
      hue: 'red',
      glyph: 'cross',
      linked: true,
    });
  });

  it('has no state while the session is unknown', () => {
    expect(spawnedRowView(waiting!, undefined)).toMatchObject({ state: null, linked: true });
  });
});
