import { MAX_SESSION_REVIEW_RUNS, type SessionReviews } from '@app/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { reviewScenario } from '../../../../../test/fixtures/v2/session/panels/review/data';
import { workerBySlug } from '../../../../../test/fixtures/v2/shared/sessions';
import { fixtureId, fixtureTime } from '../../../../../test/fixtures/v2/shared/ids';
import {
  cachedRun,
  parsePullRequestFrame,
  parseReviewsFrame,
  patchRun,
  revertRun,
  withRun,
} from './review-cache';

afterEach(() => {
  vi.restoreAllMocks();
});

/**
 * The reviews of speed-trap in a scenario.
 *
 * @param name - Scenario.
 * @returns The reviews.
 */
function reviewsOf(name: 'history' | 'reviewing' | 'ready'): SessionReviews {
  const { reviews } = reviewScenario(name, workerBySlug('speed-trap'));
  if (!('runs' in reviews)) throw new Error('No reviews');
  return reviews;
}

describe('frames', () => {
  it('parses a reviews frame and ignores one that does not match the protocol', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const reviews = reviewsOf('reviewing');
    expect(parseReviewsFrame(JSON.parse(JSON.stringify(reviews)))).toEqual(reviews);
    expect(parseReviewsFrame({ reviewer: null, runs: [] })).toBeNull();
    expect(console.warn).toHaveBeenCalledTimes(1);
  });

  it('parses a pull-request frame, null included', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const detail = reviewScenario('ready', workerBySlug('speed-trap')).pullRequest;
    expect(parsePullRequestFrame(JSON.parse(JSON.stringify(detail)))).toEqual(detail);
    expect(parsePullRequestFrame(null)).toBeNull();
    expect(parsePullRequestFrame({ number: 'x' })).toBeUndefined();
  });
});

describe('withRun', () => {
  it('adds a new run first and replaces a known one in place', () => {
    const reviews = reviewsOf('reviewing');
    const [running, older] = reviews.runs;
    const created = { ...running!, id: fixtureId(7, 999), requestedAt: fixtureTime(119) };
    expect(withRun(reviews, created)?.runs.map((run) => run.id)).toEqual([
      created.id,
      running!.id,
      older!.id,
    ]);
    const cancelled = { ...running!, status: 'cancelled' as const };
    expect(withRun(reviews, cancelled)?.runs).toEqual([cancelled, older]);
    expect(withRun(undefined, created)).toBeUndefined();
  });

  it('keeps no more runs than the API lists', () => {
    const reviews = reviewsOf('history');
    const many = {
      ...reviews,
      runs: Array.from({ length: MAX_SESSION_REVIEW_RUNS }, (_, index) => ({
        ...reviews.runs[0]!,
        id: fixtureId(7, 500 + index),
        requestedAt: fixtureTime(10 + index),
      })),
    };
    const created = { ...reviews.runs[0]!, id: fixtureId(7, 999), requestedAt: fixtureTime(119) };
    const next = withRun(many, created)!;
    expect(next.runs).toHaveLength(MAX_SESSION_REVIEW_RUNS);
    expect(next.runs[0]!.id).toBe(created.id);
  });
});

describe('patchRun and revertRun', () => {
  it('changes one run and undoes it while nothing replaced that run', () => {
    const reviews = reviewsOf('history');
    const run = reviews.runs[2]!;
    const patched = patchRun(reviews, run.id, { archivedAt: fixtureTime(119) })!;
    const optimistic = cachedRun(patched, run.id)!;
    expect(optimistic.archivedAt).toBe(fixtureTime(119));
    expect(patched.runs.filter((candidate) => candidate !== optimistic)).toEqual(
      reviews.runs.filter((candidate) => candidate !== run),
    );
    expect(revertRun(patched, optimistic, run)?.runs).toEqual(reviews.runs);
  });

  it('leaves a run that a frame replaced since', () => {
    const reviews = reviewsOf('history');
    const run = reviews.runs[0]!;
    const patched = patchRun(reviews, run.id, { archivedAt: fixtureTime(119) })!;
    const optimistic = cachedRun(patched, run.id)!;
    const fromFrame = {
      ...reviews,
      runs: [{ ...run, summary: 'Newer' }, ...reviews.runs.slice(1)],
    };
    expect(revertRun(fromFrame, optimistic, run)).toBe(fromFrame);
  });

  it('ignores a run that is not cached', () => {
    const reviews = reviewsOf('ready');
    expect(patchRun(reviews, fixtureId(7, 1), { archivedAt: null })).toBe(reviews);
    expect(patchRun(undefined, fixtureId(7, 1), { archivedAt: null })).toBeUndefined();
  });
});
