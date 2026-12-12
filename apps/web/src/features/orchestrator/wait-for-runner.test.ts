import type { SessionDetail } from '@app/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { sessionStreams } from '../../../test/fixtures/v2';
import { STARTED_ORCHESTRATOR_ID } from '../../../test/fixtures/v2/orchestrator/data';
import { RunnerWaitError, runnerStarted, waitForRunner } from './wait-for-runner';

/** The session the home creates, its sandbox still starting. */
const starting: SessionDetail = sessionStreams()[STARTED_ORCHESTRATOR_ID]!.status;

/** The same session once its runner connected. */
const up: SessionDetail = {
  ...starting,
  status: 'ready',
  activity: 'idle',
  sandbox: { ...starting.sandbox!, status: 'running', runnerConnected: true },
};

/**
 * Answers `GET /api/sessions/:id` with each session in turn (the last one again after).
 *
 * @param answers - The sessions.
 * @returns The fetch stub, to count its calls.
 */
function serve(...answers: SessionDetail[]) {
  let call = 0;
  const fetch = vi.fn(() => {
    const session = answers[Math.min(call, answers.length - 1)];
    call += 1;
    return Promise.resolve(
      new Response(JSON.stringify(session), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
  });
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('runnerStarted', () => {
  it('needs the session past provisioning and its runner connected', () => {
    expect(runnerStarted(starting)).toBe(false);
    expect(runnerStarted(up)).toBe(true);
    expect(runnerStarted({ ...up, sandbox: { ...up.sandbox!, runnerConnected: false } })).toBe(
      false,
    );
    expect(runnerStarted({ ...up, sandbox: null })).toBe(false);
  });
});

describe('waitForRunner', () => {
  it('asks again, at growing intervals, until the runner is up', async () => {
    vi.useFakeTimers();
    const fetch = serve(starting, starting, up);
    const waited = waitForRunner(STARTED_ORCHESTRATOR_ID);
    await vi.advanceTimersByTimeAsync(250);
    expect(fetch).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(499);
    expect(fetch).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    await expect(waited).resolves.toEqual(up);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('gives up when the session ends first', async () => {
    serve({ ...starting, status: 'failed', activity: 'failed' });
    await expect(waitForRunner(STARTED_ORCHESTRATOR_ID)).rejects.toEqual(
      new RunnerWaitError("The orchestrator's session is failed: your message was not sent."),
    );
  });

  it('gives up when the time runs out, keeping the message', async () => {
    serve(starting);
    const failure = waitForRunner(STARTED_ORCHESTRATOR_ID, undefined, 0);
    await expect(failure).rejects.toBeInstanceOf(RunnerWaitError);
    await expect(failure).rejects.toThrow('your message and files are kept');
  });

  it('stops when the home goes away', async () => {
    serve(starting);
    const controller = new AbortController();
    const waited = waitForRunner(STARTED_ORCHESTRATOR_ID, controller.signal);
    controller.abort();
    await expect(waited).rejects.toMatchObject({ name: 'AbortError' });
  });
});
