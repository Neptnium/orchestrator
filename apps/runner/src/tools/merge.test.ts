import {
  MERGE_TOOL_NAME as PROTOCOL_MERGE_TOOL_NAME,
  type RunnerMergeOutcome,
} from '@app/protocol';
import { describe, expect, it, vi } from 'vitest';
import { merge } from './merge.js';
import { runMergeTool } from './merge-tool.js';
import { MERGE_TOOL_NAME, TOOL_EXIT_PENDING, TOOL_EXIT_USAGE } from './tool-protocol.js';
import { ToolRequestSchema } from './tool-server.js';

const sessionId = 'c0ffee00-0000-4000-8000-000000000001';
const endpoint = { serverUrl: 'http://server.test', token: 'test-runner-token' };
const sha = 'a'.repeat(40);

function answering(outcome: RunnerMergeOutcome) {
  return vi.fn<(url: string | URL | Request, options?: RequestInit) => Promise<Response>>(() =>
    Promise.resolve(Response.json(outcome)),
  );
}

describe('orch-merge', () => {
  it('has the name the protocol gives it', () => {
    expect(MERGE_TOOL_NAME).toBe(PROTOCOL_MERGE_TOOL_NAME);
  });

  it('accepts a merge request on the tool socket, and only a valid one', () => {
    const base = { v: 1, tool: 'merge', sessionId } as const;
    expect(ToolRequestSchema.safeParse(base).success).toBe(true);
    expect(
      ToolRequestSchema.safeParse({ ...base, method: 'squash', expectedHeadSha: sha }).success,
    ).toBe(true);
    expect(ToolRequestSchema.safeParse({ ...base, method: 'octopus' }).success).toBe(false);
    expect(ToolRequestSchema.safeParse({ ...base, expectedHeadSha: 'HEAD' }).success).toBe(false);
  });

  it.each([['--method', 'octopus'], ['--sha', 'HEAD'], ['extra']])(
    'refuses wrong usage %j before asking the runner',
    async (...args) => {
      const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
      try {
        expect(await merge(args)).toBe(TOOL_EXIT_USAGE);
      } finally {
        stderr.mockRestore();
      }
    },
  );

  it('sends the command with the runner token and prints a merge', async () => {
    const fetchMock = answering({
      outcome: 'merged',
      message: 'The pull request was merged.',
      code: null,
      requestId: null,
      sha: 'b'.repeat(40),
    });
    const answer = await runMergeTool(
      endpoint,
      sessionId,
      { method: 'squash', expectedHeadSha: sha },
      new AbortController().signal,
      fetchMock,
    );
    expect(answer.exitCode).toBe(0);
    expect(answer.stdout).toContain('merged: The pull request was merged.');
    const [url, options] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe(`http://server.test/api/runner/sessions/${sessionId}/merge`);
    expect(options?.headers).toMatchObject({ authorization: 'Bearer test-runner-token' });
    const sent = JSON.parse(options?.body as string) as Record<string, unknown>;
    expect(sent).toMatchObject({ method: 'squash', expectedHeadSha: sha });
    expect(sent.id).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('exits pending when a person decides, refused with the reason otherwise', async () => {
    const pending = await runMergeTool(
      endpoint,
      sessionId,
      {},
      new AbortController().signal,
      answering({
        outcome: 'pending',
        message: 'A merge request is waiting for a person to approve it.',
        code: null,
        requestId: 'c0ffee00-0000-4000-8000-000000000002',
        sha: null,
      }),
    );
    expect(pending.exitCode).toBe(TOOL_EXIT_PENDING);
    expect(pending.stdout).toMatch(/^pending: /);
    const refused = await runMergeTool(
      endpoint,
      sessionId,
      {},
      new AbortController().signal,
      answering({
        outcome: 'refused',
        message: 'Checks are still running.',
        code: 'checks_not_passed',
        requestId: null,
        sha: null,
      }),
    );
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr).toBe(
      'orch-merge: refused (checks_not_passed): Checks are still running.\n',
    );
  });

  it('after a lost answer, asks again with the same key until the merge it started ends', async () => {
    const merged = {
      outcome: 'merged',
      message: 'The pull request was merged.',
      code: null,
      requestId: null,
      sha: 'b'.repeat(40),
    } satisfies RunnerMergeOutcome;
    const running = {
      outcome: 'refused',
      message: 'A merge started by this command is still running.',
      code: 'merge_in_progress',
      requestId: null,
      sha: null,
    } satisfies RunnerMergeOutcome;
    const fetchMock = vi
      .fn<(url: string | URL | Request, options?: RequestInit) => Promise<Response>>()
      // The request reached the server, the answer did not come back.
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockResolvedValueOnce(Response.json(running))
      .mockResolvedValueOnce(Response.json(merged));
    const answer = await runMergeTool(
      endpoint,
      sessionId,
      {},
      new AbortController().signal,
      fetchMock,
      () => Promise.resolve(),
    );
    expect(answer.exitCode).toBe(0);
    expect(answer.stdout).toContain('merged: The pull request was merged.');
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const bodies = new Set(fetchMock.mock.calls.map(([, options]) => options?.body as string));
    expect(bodies.size).toBe(1);
  });

  it('says the outcome is unknown when the server cannot be reached again', async () => {
    const fetchMock = vi
      .fn<(url: string | URL | Request, options?: RequestInit) => Promise<Response>>()
      .mockRejectedValue(new TypeError('fetch failed'));
    const answer = await runMergeTool(
      endpoint,
      sessionId,
      {},
      new AbortController().signal,
      fetchMock,
      () => Promise.resolve(),
    );
    expect(answer.exitCode).toBe(1);
    expect(answer.stderr).toContain('could not tell whether the merge happened');
  });

  it('repeats only a command that never reached the server, with the same key', async () => {
    const fetchMock = vi
      .fn<(url: string | URL | Request, options?: RequestInit) => Promise<Response>>()
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockResolvedValueOnce(Response.json({ message: 'boom' }, { status: 502 }));
    const answer = await runMergeTool(
      endpoint,
      sessionId,
      {},
      new AbortController().signal,
      fetchMock,
    );
    expect(answer.exitCode).toBe(1);
    expect(answer.stderr).toBe('orch-merge: boom\n');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [first, second] = fetchMock.mock.calls.map(([, options]) => options?.body as string);
    expect(first).toBe(second);
  });
});
