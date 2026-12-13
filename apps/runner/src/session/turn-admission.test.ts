import { afterEach, expect, it, vi } from 'vitest';
import { admitTurn } from './turn-admission.js';

const endpoint = { serverUrl: 'http://server.example.test', runnerToken: 'fixture-token' };

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('keeps waiting through a transient outage past the former admission deadline', async () => {
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  // Expire the former 30-second admission deadline during the first retry wait.
  vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => timeout(ms === 30_000 ? 50 : ms));
  const fetch = vi
    .fn()
    .mockRejectedValueOnce(new TypeError('Server restarting'))
    .mockResolvedValueOnce(new Response(null, { status: 409 }))
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(new Response(null, { status: 204 }));
  vi.stubGlobal('fetch', fetch);

  expect(
    await admitTurn(endpoint, 'session', 'command', 4, new AbortController().signal),
  ).toBeNull();
  expect(fetch).toHaveBeenCalledTimes(4);
});

it('returns immediately when the session shuts down during an outage', async () => {
  const shutdown = new AbortController();
  const fetch = vi.fn(() => {
    shutdown.abort();
    return Promise.resolve(new Response(null, { status: 503 }));
  });
  vi.stubGlobal('fetch', fetch);

  expect(await admitTurn(endpoint, 'session', 'command', 4, shutdown.signal)).toBe('aborted');
  expect(fetch).toHaveBeenCalledTimes(1);
});

it.each([
  [401, 'admission_unavailable'],
  [404, 'admission_unavailable'],
  [429, 'budget_exhausted'],
])('returns a definitive refusal for HTTP %i', async (status, reason) => {
  const fetch = vi.fn().mockResolvedValueOnce(new Response(null, { status }));
  vi.stubGlobal('fetch', fetch);

  expect(await admitTurn(endpoint, 'session', 'command', 4, new AbortController().signal)).toBe(
    reason,
  );
  expect(fetch).toHaveBeenCalledTimes(1);
});
