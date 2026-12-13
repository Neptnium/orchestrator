import { describe, expect, it } from 'vitest';
import { createLogger } from '../log.js';
import {
  credentialRepoUrl,
  GitCredentialBroker,
  parseGitCredentialInput,
  type GitCredentialBrokerOptions,
} from './credential-broker.js';

const SESSION = '0b6f1c1e-5d2a-4c3b-9a8e-7f6d5c4b3a21';
const REPO = 'https://git.example.com/acme/app.git';
const INPUT = 'protocol=https\nhost=git.example.com\npath=acme/app.git\n\n';
const HOUR = 3_600_000;

interface Call {
  url: string;
  init: RequestInit;
  body: { requestId: string; operation: string; repoUrl: string; fresh: boolean };
}

// A broker whose server answers from `answer` and whose clock tests move.
type Answer = (
  body: Call['body'],
  index: number,
  now: number,
) => { status: number; body: unknown } | Error;

// The server's usual answer: a new token per request, valid for an hour.
const issueToken: Answer = (body, index, now) => ({
  status: 200,
  body: {
    requestId: body.requestId,
    username: 'x-access-token',
    token: `token-number-${String(index)}`,
    expiresAt: new Date(now + HOUR).toISOString(),
  },
});

function setup(answer: Answer = issueToken, overrides: Partial<GitCredentialBrokerOptions> = {}) {
  const calls: Call[] = [];
  const registered: string[] = [];
  const clock = { now: Date.parse('2026-12-12T10:00:00Z') };
  let operation: 'fetch' | 'push' = 'push';
  const broker = new GitCredentialBroker({
    sessionId: SESSION,
    repoUrl: REPO,
    operation: () => operation,
    serverUrl: 'http://server:3000',
    runnerToken: 'runner-token-secret',
    registerSecret: (value) => registered.push(value),
    log: createLogger('silent'),
    now: () => clock.now,
    fetch: (url, init) => {
      const body = JSON.parse(init?.body as string) as Call['body'];
      const href = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
      calls.push({ url: href, init: init ?? {}, body });
      const result = answer(body, calls.length, clock.now);
      if (result instanceof Error) return Promise.reject(result);
      return Promise.resolve(
        new Response(typeof result.body === 'string' ? result.body : JSON.stringify(result.body), {
          status: result.status,
        }),
      );
    },
    ...overrides,
  });
  return {
    broker,
    calls,
    registered,
    clock,
    setOperation: (value: 'fetch' | 'push') => {
      operation = value;
    },
  };
}

describe('parseGitCredentialInput', () => {
  it('reads the attributes up to the empty line, keeps "=" in values and ignores the rest', () => {
    expect(
      parseGitCredentialInput(
        'protocol=https\r\nhost=h.example:8443\npath=a/b.git\nwwwauth[]=Basic realm="x"\npassword=p=q\n\nusername=after\n',
      ),
    ).toEqual({ protocol: 'https', host: 'h.example:8443', path: 'a/b.git', password: 'p=q' });
  });
});

describe('credentialRepoUrl', () => {
  it.each([
    [{ protocol: 'https', host: 'git.example.com', path: 'acme/app.git' }, REPO],
    [
      { protocol: 'https', host: 'git.example.com:8443', path: '/acme/app' },
      'https://git.example.com:8443/acme/app',
    ],
    [{ protocol: 'http', host: 'git.example.com', path: 'acme/app.git' }, null],
    [{ protocol: 'https', host: 'git.example.com' }, null],
    [{ protocol: 'https', host: '127.0.0.1', path: 'acme/app.git' }, null],
    [{ protocol: 'https', path: 'acme/app.git' }, null],
  ])('%j → %s', (input, expected) => {
    expect(credentialRepoUrl(input)).toBe(expected);
  });
});

describe('GitCredentialBroker', () => {
  it('asks the server with the runner token, registers the token and answers git', async () => {
    const { broker, calls, registered } = setup();
    const answer = await broker.answer('get', INPUT);
    const expiry = Date.parse('2026-12-12T11:00:00Z') / 1000;
    expect(answer).toBe(
      `username=x-access-token\npassword=token-number-1\npassword_expiry_utc=${String(expiry)}\n`,
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(`http://server:3000/api/runner/sessions/${SESSION}/git-credential`);
    expect(calls[0]!.init).toMatchObject({ method: 'POST', redirect: 'error', cache: 'no-store' });
    expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe(
      'Bearer runner-token-secret',
    );
    expect(calls[0]!.body).toEqual({
      requestId: expect.any(String) as string,
      operation: 'push',
      repoUrl: REPO,
      fresh: false,
    });
    expect(registered).toContain('token-number-1');
  });

  it('reuses the held credential for the same repository and operation while it stays valid', async () => {
    const { broker, calls, clock } = setup();
    await broker.answer('get', INPUT);
    // Same repository written differently: case and no .git.
    await broker.answer('get', 'protocol=https\nhost=GIT.example.com\npath=Acme/App\n\n');
    expect(calls).toHaveLength(1);
    // A minute before expiry it is not handed out any more.
    clock.now += HOUR - 59_000;
    expect(await broker.answer('get', INPUT)).toContain('password=token-number-2');
    expect(calls).toHaveLength(2);
  });

  it('asks again when the operation changes', async () => {
    const { broker, calls, setOperation } = setup();
    await broker.answer('get', INPUT);
    setOperation('fetch');
    await broker.answer('get', INPUT);
    expect(calls.map((call) => call.body.operation)).toEqual(['push', 'fetch']);
  });

  it('answers nothing, and asks nothing, about another repository or host', async () => {
    const { broker, calls } = setup();
    for (const input of [
      'protocol=https\nhost=git.example.com\npath=acme/other.git\n\n',
      'protocol=https\nhost=evil.example.com\npath=acme/app.git\n\n',
      'protocol=https\nhost=git.example.com\n\n',
    ]) {
      expect(await broker.answer('get', input)).toBe('');
    }
    expect(calls).toEqual([]);
  });

  it('drops the credential git erases, asks fresh, and never hands the erased token again', async () => {
    let token = 'token-revoked';
    const { broker, calls } = setup((body) => ({
      status: 200,
      body: {
        requestId: body.requestId,
        username: 'x-access-token',
        token,
        expiresAt: new Date(Date.parse('2026-12-12T10:00:00Z') + HOUR).toISOString(),
      },
    }));
    await broker.answer('get', INPUT);
    expect(await broker.answer('erase', `${INPUT.trimEnd()}\npassword=token-revoked\n\n`)).toBe('');
    // The server answers the same token again: git gets nothing, and the next ask stays fresh.
    expect(await broker.answer('get', INPUT)).toBe('');
    token = 'token-new-one';
    expect(await broker.answer('get', INPUT)).toContain('password=token-new-one');
    expect(calls.map((call) => call.body.fresh)).toEqual([false, true, true]);
    // Fresh only once it got one.
    await broker.answer(
      'erase',
      'protocol=https\nhost=git.example.com\npath=acme/app.git\npassword=older-token\n\n',
    );
    await broker.answer('get', INPUT);
    expect(calls).toHaveLength(3);
  });

  it('drops the held credential on an erase without a password', async () => {
    const { broker, calls } = setup();
    await broker.answer('get', INPUT);
    await broker.answer('erase', INPUT);
    await broker.answer('get', INPUT);
    expect(calls.map((call) => call.body.fresh)).toEqual([false, true]);
  });

  it('ignores store', async () => {
    const { broker, calls } = setup();
    expect(await broker.answer('store', `${INPUT.trimEnd()}\npassword=whatever-token\n\n`)).toBe(
      '',
    );
    expect(calls).toEqual([]);
  });

  it.each([
    ['a plain 404 (an older server)', { status: 404, body: 'Not Found' }],
    [
      'an error body',
      {
        status: 403,
        body: {
          statusCode: 403,
          error: 'Forbidden',
          message: 'no',
          code: 'repository_mismatch',
          requestId: null,
          retryAt: null,
        },
      },
    ],
    [
      'an answer for another request',
      {
        status: 200,
        body: {
          requestId: '5d1e2f3a-4b5c-4d6e-8f70-819203a4b5c6',
          username: 'u',
          token: 'token-other-req',
          expiresAt: '2026-12-12T11:00:00.000Z',
        },
      },
    ],
    ['a token too short to redact', { status: 200, body: null }],
    ['a credential that expires within a minute', null],
  ])('answers nothing for %s', async (_what, result) => {
    const { broker, registered } = setup((body) =>
      result === null
        ? {
            status: 200,
            body: {
              requestId: body.requestId,
              username: 'u',
              token: 'token-expiring',
              expiresAt: '2026-12-12T10:00:30.000Z',
            },
          }
        : result.body === null
          ? {
              status: 200,
              body: {
                requestId: body.requestId,
                username: 'u',
                token: 'short',
                expiresAt: '2026-12-12T11:00:00.000Z',
              },
            }
          : result,
    );
    expect(await broker.answer('get', INPUT)).toBe('');
    if (result === null) expect(registered).toContain('token-expiring');
  });

  it('answers nothing when the server cannot be reached', async () => {
    const { broker } = setup(() => new Error('connect ECONNREFUSED'));
    expect(await broker.answer('get', INPUT)).toBe('');
  });

  it('keeps asking fresh after a rate-limited fresh request', async () => {
    let limited = true;
    const { broker, calls } = setup((body, index) =>
      index > 1 && limited
        ? {
            status: 429,
            body: {
              statusCode: 429,
              error: 'Too Many Requests',
              message: 'later',
              code: 'rate_limited',
              requestId: body.requestId,
              retryAt: '2026-12-12T10:01:00.000Z',
            },
          }
        : {
            status: 200,
            body: {
              requestId: body.requestId,
              username: 'u',
              token: `token-number-${String(index)}`,
              expiresAt: '2026-12-12T11:00:00.000Z',
            },
          },
    );
    await broker.answer('get', INPUT);
    await broker.answer('erase', INPUT);
    expect(await broker.answer('get', INPUT)).toBe('');
    limited = false;
    expect(await broker.answer('get', INPUT)).toContain('password=token-number-3');
    expect(calls.map((call) => call.body.fresh)).toEqual([false, true, true]);
  });

  it('shares one request between concurrent asks', async () => {
    const { broker, calls } = setup();
    const answers = await Promise.all([broker.answer('get', INPUT), broker.answer('get', INPUT)]);
    expect(answers[0]).toBe(answers[1]);
    expect(calls).toHaveLength(1);
  });

  it('discards an answer that arrives after clear(), and aborts the request', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let aborted = false;
    let calls = 0;
    const { broker } = setup(undefined, {
      fetch: async (_url, init) => {
        calls += 1;
        const body = JSON.parse(init?.body as string) as { requestId: string };
        init?.signal?.addEventListener('abort', () => {
          aborted = true;
        });
        await held;
        return new Response(
          JSON.stringify({
            requestId: body.requestId,
            username: 'u',
            token: `token-late-${String(calls)}`,
            expiresAt: '2026-12-12T11:00:00.000Z',
          }),
          { status: 200 },
        );
      },
    });
    const pending = broker.answer('get', INPUT);
    await new Promise((resolve) => setTimeout(resolve, 10));
    broker.clear();
    release();
    expect(await pending).toBe('');
    expect(aborted).toBe(true);
    // Nothing was kept: the next get asks again.
    expect(await broker.answer('get', INPUT)).toContain('password=token-late-2');
  });

  it('holds nothing after clear()', async () => {
    const { broker, calls } = setup();
    await broker.answer('get', INPUT);
    broker.clear();
    await broker.answer('get', INPUT);
    expect(calls).toHaveLength(2);
  });

  it('keeps new requests coalesced when a pre-transfer request returns late', async () => {
    const requests: Array<() => void> = [];
    const { broker } = setup(undefined, {
      fetch: async (_url, init) => {
        const index = requests.length + 1;
        const body = JSON.parse(init?.body as string) as { requestId: string };
        await new Promise<void>((resolve) => requests.push(resolve));
        return Response.json({
          requestId: body.requestId,
          username: 'u',
          token: `token-transfer-${String(index)}`,
          expiresAt: '2026-12-12T11:00:00.000Z',
        });
      },
    });
    const previous = broker.answer('get', INPUT);
    broker.clear();
    const current = broker.answer('get', INPUT);
    requests[0]?.();
    expect(await previous).toBe('');
    const concurrent = broker.answer('get', INPUT);
    expect(requests).toHaveLength(2);
    requests[1]?.();
    const expected = await current;
    expect(expected).toContain('password=token-transfer-2');
    expect(await concurrent).toBe(expected);
  });

  it('never answers without a repository of its own', async () => {
    const { broker, calls } = setup(undefined, { repoUrl: null });
    expect(await broker.answer('get', INPUT)).toBe('');
    expect(calls).toEqual([]);
  });
});
