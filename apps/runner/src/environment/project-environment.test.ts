import { randomUUID } from 'node:crypto';
import { MAX_RUNNER_ENVIRONMENT_ATTEMPTS, RUNNER_ENVIRONMENT_TIMEOUT_MS } from '@app/protocol';
import { afterEach, expect, it, vi } from 'vitest';
import { fetchProjectEnvironment } from './project-environment.js';

const endpoint = { serverUrl: 'http://example.test', runnerToken: 'test-token' };

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('uses the protocol deadline on every try, including during body reads', async () => {
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  const deadline = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => timeout(15));
  const get = vi.fn<typeof fetch>((_url, init) => {
    const body = new ReadableStream({
      start(controller) {
        init?.signal?.addEventListener('abort', () => {
          controller.error(init.signal?.reason);
        });
      },
    });
    return Promise.resolve(new Response(body));
  });
  vi.stubGlobal('fetch', get);
  expect(
    await fetchProjectEnvironment(endpoint, randomUUID(), new AbortController().signal, true),
  ).toBeNull();
  expect(deadline.mock.calls).toEqual(
    Array.from({ length: MAX_RUNNER_ENVIRONMENT_ATTEMPTS }, () => [RUNNER_ENVIRONMENT_TIMEOUT_MS]),
  );
  expect(get).toHaveBeenCalledTimes(MAX_RUNNER_ENVIRONMENT_ATTEMPTS);
});

it('refuses redirects and invalid responses, including an unrelated request id or a reserved name', async () => {
  const get = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ requestId: randomUUID(), variables: [] }))
    .mockImplementationOnce((_url, init) => {
      if (typeof init?.body !== 'string') throw new Error('Expected a JSON body');
      const { requestId } = JSON.parse(init.body) as { requestId: string };
      return Promise.resolve(
        Response.json({
          requestId,
          variables: [{ name: 'ORCH_RUNNER_TOKEN', value: randomUUID() }],
        }),
      );
    })
    .mockResolvedValueOnce(Response.redirect('https://unrelated.test/'));
  vi.stubGlobal('fetch', get);
  expect(
    await fetchProjectEnvironment(endpoint, randomUUID(), new AbortController().signal, true),
  ).toBeNull();
  expect(get.mock.calls.every(([, options]) => options?.redirect === 'error')).toBe(true);
});

it('aborts an in-flight request without another try', async () => {
  const abort = new AbortController();
  const get = vi.fn<typeof fetch>((_url, init) => {
    abort.abort();
    init?.signal?.throwIfAborted();
    throw new Error('Request was not aborted');
  });
  vi.stubGlobal('fetch', get);
  expect(await fetchProjectEnvironment(endpoint, randomUUID(), abort.signal, true)).toBeNull();
  expect(get).toHaveBeenCalledOnce();
});
