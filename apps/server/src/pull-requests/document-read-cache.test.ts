import { HttpException } from '@nestjs/common';
import { afterEach, expect, it, vi } from 'vitest';
import { GitHostError } from '../git-host/git-host-provider.js';
import { TrackerRequestError } from '../issue-trackers/issue-tracker-provider.js';
import { DocumentReadCache, documentReadProblem, rateLimitProblem } from './document-read-cache.js';

afterEach(() => {
  vi.useRealTimers();
});

it('shares a pending read and keeps its result for 30 seconds', async () => {
  vi.useFakeTimers();
  const cache = new DocumentReadCache<string>();
  const read = vi.fn(() => Promise.resolve('body'));
  const [a, b] = await Promise.all([cache.get('k', 'h', read), cache.get('k', 'h', read)]);
  expect([a, b]).toEqual(['body', 'body']);
  expect(read).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(29_000);
  await cache.get('k', 'h', read);
  expect(read).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(2_000);
  await cache.get('k', 'h', read);
  expect(read).toHaveBeenCalledTimes(2);
});

it('does not keep a failure, and waits out a rate limit for every key of the host', async () => {
  const cache = new DocumentReadCache<string>();
  const failing = vi.fn(() => Promise.reject(new GitHostError('server', 'down')));
  await expect(cache.get('k', 'h', failing)).rejects.toBeInstanceOf(GitHostError);
  const ok = vi.fn(() => Promise.resolve('body'));
  expect(await cache.get('k', 'h', ok)).toBe('body');

  const limited = () =>
    Promise.reject(
      new GitHostError('rate_limited', 'slow down', { retryAt: new Date(Date.now() + 60_000) }),
    );
  await expect(cache.get('other', 'h', limited)).rejects.toBeInstanceOf(GitHostError);
  const blocked = vi.fn(() => Promise.resolve('never'));
  await expect(cache.get('third', 'h', blocked)).rejects.toMatchObject({ status: 429 });
  expect(blocked).not.toHaveBeenCalled();
  expect(await cache.get('third', 'other-host', ok)).toBe('body');
});

it('maps provider failures to answers without provider text', () => {
  const status = (error: unknown) =>
    (documentReadProblem(error, 'issue') as HttpException).getStatus();
  expect(status(new GitHostError('not_found', 'x'))).toBe(404);
  expect(status(new GitHostError('forbidden', 'x'))).toBe(502);
  expect(status(new GitHostError('timeout', 'x'))).toBe(504);
  expect(status(new GitHostError('not_configured', 'x'))).toBe(501);
  expect(status(new GitHostError('transport', 'x'))).toBe(502);
  const plain = new Error('bug');
  expect(documentReadProblem(plain, 'issue')).toBe(plain);
});

it('waits out an issue tracker’s 429 and answers 429 meanwhile', async () => {
  const cache = new DocumentReadCache<string>();
  const until = new Date(Date.now() + 45_000);
  await expect(
    cache.get('a', 'tracker', () => Promise.reject(new TrackerRequestError(429, until))),
  ).rejects.toBeInstanceOf(TrackerRequestError);
  const blocked = vi.fn(() => Promise.resolve('never'));
  await expect(cache.get('b', 'tracker', blocked)).rejects.toMatchObject({ status: 429 });
  expect(blocked).not.toHaveBeenCalled();
  expect(rateLimitProblem(new TrackerRequestError(429, until))?.getStatus()).toBe(429);
  expect(rateLimitProblem(new TrackerRequestError(500))).toBeNull();
});
