import { randomUUID } from 'node:crypto';
import { MAX_RUNNER_ENVIRONMENT_ATTEMPTS, RUNNER_ENVIRONMENT_TIMEOUT_MS } from '@app/protocol';
import { afterEach, expect, it, vi } from 'vitest';
import { fetchProjectEnvironment, ProjectEnvironmentPolicyRefusal } from './project-environment.js';

const endpoint = { serverUrl: 'http://example.test', runnerToken: 'test-token' };

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('propagates a policy refusal for this request without retrying', async () => {
  const message = 'MCP server docs is outside the organization policy allowlist.';
  const get = vi.fn<typeof fetch>((_url, init) => {
    if (typeof init?.body !== 'string') throw new Error('Expected a JSON body');
    const { requestId } = JSON.parse(init.body) as { requestId: string };
    return Promise.resolve(
      Response.json(
        {
          requestId,
          statusCode: 403,
          error: 'Forbidden',
          code: 'policy_violation',
          message,
        },
        { status: 403 },
      ),
    );
  });
  vi.stubGlobal('fetch', get);
  await expect(
    fetchProjectEnvironment(endpoint, randomUUID(), new AbortController().signal, true),
  ).rejects.toThrow(new ProjectEnvironmentPolicyRefusal(message));
  expect(get).toHaveBeenCalledOnce();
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

it('recovers from a short transport outage without exhausting all attempts', async () => {
  let available = false;
  const recovery = setTimeout(() => {
    available = true;
  }, 50);
  const get = vi.fn<typeof fetch>((_url, init) => {
    if (!available) return Promise.reject(new TypeError('Connection refused'));
    if (typeof init?.body !== 'string') throw new Error('Expected a JSON body');
    const { requestId } = JSON.parse(init.body) as { requestId: string };
    return Promise.resolve(
      Response.json({ requestId, variables: [{ name: 'PROJECT_MODE', value: 'ready' }] }),
    );
  });
  vi.stubGlobal('fetch', get);
  try {
    expect(
      await fetchProjectEnvironment(endpoint, randomUUID(), new AbortController().signal, true),
    ).toEqual({ variables: { PROJECT_MODE: 'ready' }, mcpServers: [] });
    expect(get).toHaveBeenCalledTimes(2);
  } finally {
    clearTimeout(recovery);
  }
});

it('aborts a pending retry without another request', async () => {
  const abort = new AbortController();
  const get = vi.fn<typeof fetch>().mockRejectedValue(new TypeError('Connection refused'));
  vi.stubGlobal('fetch', get);
  const shutdown = setTimeout(() => {
    abort.abort();
  }, 50);
  try {
    expect(await fetchProjectEnvironment(endpoint, randomUUID(), abort.signal, true)).toBeNull();
    expect(abort.signal.aborted).toBe(true);
    expect(get).toHaveBeenCalledOnce();
  } finally {
    clearTimeout(shutdown);
  }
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

it('reports a correlated external secret failure after retrying, without exposing error text', async () => {
  const externalDetail = randomUUID();
  const get = vi.fn<typeof fetch>((_url, init) => {
    if (typeof init?.body !== 'string') throw new Error('Expected a JSON body');
    const { requestId } = JSON.parse(init.body) as { requestId: string };
    return Promise.resolve(
      Response.json(
        {
          statusCode: 502,
          error: 'Bad Gateway',
          code: 'secret_unavailable',
          message: externalDetail,
          requestId,
        },
        { status: 502 },
      ),
    );
  });
  vi.stubGlobal('fetch', get);
  await expect(
    fetchProjectEnvironment(endpoint, randomUUID(), new AbortController().signal, false),
  ).rejects.toThrow(
    'Could not start the session because an external environment secret is unavailable',
  );
  expect(get).toHaveBeenCalledTimes(MAX_RUNNER_ENVIRONMENT_ATTEMPTS);
});
