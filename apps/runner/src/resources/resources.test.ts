import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createLogger } from '../log.js';
import { ToolServer } from '../tools/tool-server.js';
import { runResourceCli } from './cli.js';
import { runResourceTool } from './resource-tool.js';

const sessionId = 'c0ffee00-0000-4000-8000-000000000001';
const joinedRequestId = 'c0ffee00-0000-4000-8000-000000000002';
const now = '2026-12-13T21:02:00.000Z';
const expires = '2026-12-13T21:07:00.000Z';
const current = { cpus: 2, memoryBytes: 2 * 1024 ** 3 };

it.each([
  ['request', '--cpu', '2', '--memory', 'bad'],
  ['request', '--cpu', '0', '--memory', '2GiB'],
  ['request', '--cpu', '1.0001', '--memory', '2GiB'],
  ['request', '--cpu', '2', '--cpu', '4', '--memory', '2GiB'],
  ['status', 'unexpected'],
])('rejects malformed command arguments %j', async (...args) => {
  const io = { stdout: vi.fn(), stderr: vi.fn() };
  expect(await runResourceCli(args, {}, io)).toBe(2);
  expect(io.stderr).toHaveBeenCalledWith(expect.stringMatching(/^orch-resources:/));
  expect(io.stdout).not.toHaveBeenCalled();
});

it('waits for the final outcome of the request returned by the server, including on rejoin', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'orch-res-'));
  const socket = join(directory, 'tool.sock');
  const endpoint = { serverUrl: 'http://server.test', token: 'test-runner-token' };
  let input: { id: string; cpus: number; memoryBytes: number; reason: string } | undefined;
  const fetchMock = vi.fn<(url: string, options: RequestInit) => Promise<Response>>(
    (url, options) => {
      expect(options.headers).toMatchObject({ authorization: 'Bearer test-runner-token' });
      if (options.method === 'POST') {
        if (typeof options.body !== 'string') throw new Error('Expected a JSON body');
        input = JSON.parse(options.body) as typeof input;
        expect(input?.id).not.toBe(joinedRequestId);
        expect(input).toMatchObject({
          cpus: 3.125,
          memoryBytes: 3 * 1024 ** 3,
          reason: 'large build',
        });
        return Promise.resolve(
          Response.json({
            limits: current,
            request: {
              id: joinedRequestId,
              limits: current,
              state: 'pending',
              reason: input!.reason,
              message: null,
              afterSeq: 2,
              createdAt: now,
              expiresAt: expires,
            },
          }),
        );
      }
      if (!url.includes('?requestId='))
        return Promise.resolve(Response.json({ limits: current, request: null }));
      expect(url).toContain(`?requestId=${joinedRequestId}`);
      return Promise.resolve(
        Response.json({
          limits: current,
          request: {
            id: joinedRequestId,
            limits: current,
            state: 'denied',
            reason: input!.reason,
            message: 'Denied by owner.',
            afterSeq: 2,
            createdAt: now,
            expiresAt: expires,
          },
        }),
      );
    },
  );
  vi.stubGlobal('fetch', fetchMock);
  const server = await ToolServer.listen(
    socket,
    async (request, _progress, signal) => {
      if (request.tool !== 'resources') throw new Error('Expected resource tool');
      return runResourceTool(endpoint, request.sessionId, request.input, signal);
    },
    createLogger('silent'),
  );
  try {
    const env = { ORCH_SESSION_ID: sessionId, ORCH_RUNNER_SOCKET: socket };
    const io = { stdout: vi.fn(), stderr: vi.fn() };
    expect(await runResourceCli(['status'], env, io)).toBe(0);
    expect(io.stdout).toHaveBeenCalledWith(expect.stringContaining('Granted limits: 2 CPU'));
    expect(
      await runResourceCli(
        ['request', '--cpu', '3.125', '--memory', '3GiB', '--reason', 'large build'],
        env,
        io,
      ),
    ).toBe(1);
    expect(io.stdout).toHaveBeenCalledWith(expect.stringContaining('denied: Denied by owner.'));
    expect(fetchMock.mock.calls.map(([, options]) => options.method)).toEqual([
      'GET',
      'POST',
      'GET',
    ]);
  } finally {
    await server.close();
    await rm(directory, { force: true, recursive: true });
    vi.unstubAllGlobals();
  }
});
