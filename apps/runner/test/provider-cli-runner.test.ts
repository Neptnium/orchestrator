import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { GitCredentialBroker } from '../src/git/credential-broker.js';
import { createLogger } from '../src/log.js';
import { editAnswer, runPullRequestEditTool } from '../src/tools/pull-request-edit-tool.js';
import { cliCredentialRefusal, parseCliCredentialRefusal } from '../src/tools/tool-protocol.js';

const SESSION = randomUUID();

describe('the refusal a provider CLI is told', () => {
  it('keeps the server code and reason, never its message', async () => {
    const unsafe = `fake-private-detail-${randomUUID()}`;
    const broker = new GitCredentialBroker({
      sessionId: SESSION,
      repoUrl: 'https://github.com/acme/one.git',
      cli: 'github',
      operation: () => 'fetch',
      serverUrl: 'http://server.test',
      runnerToken: 'runner-token-for-tests',
      registerSecret: () => undefined,
      log: createLogger('silent'),
      fetch: (_url, init) => {
        const { requestId } = JSON.parse(init?.body as string) as { requestId: string };
        return Promise.resolve(
          Response.json(
            {
              statusCode: 501,
              error: 'unavailable',
              code: 'not_configured',
              reason: 'connection_missing',
              requestId,
              message: unsafe,
            },
            { status: 501 },
          ),
        );
      },
    });
    expect(await broker.answer('get', 'protocol=https\nhost=github.com\npath=acme/one\n')).toBe('');
    expect(broker.refusalCode).toBe('not_configured');
    expect(broker.denialReason).toBe('connection_missing');
    const line = cliCredentialRefusal(broker.refusalCode!, broker.denialReason);
    expect(line).toBe('refused not_configured connection_missing\n');
    expect(line).not.toContain(unsafe);
    expect(parseCliCredentialRefusal(line)).toEqual({
      code: 'not_configured',
      reason: 'connection_missing',
    });
    expect(parseCliCredentialRefusal('refused forbidden\n')).toEqual({ code: 'forbidden' });
    expect(parseCliCredentialRefusal('Something else\n')).toBeNull();
  });
});

describe('the runner side of gh pr edit / glab mr update', () => {
  const endpoint = { serverUrl: 'http://server.test', token: 'runner-token-for-tests' };

  it('sends the edit with the runner token and prints the pull request URL', async () => {
    const calls: { url: string; init: RequestInit | undefined }[] = [];
    const answer = await runPullRequestEditTool(
      endpoint,
      SESSION,
      { title: 'New title', draft: false },
      new AbortController().signal,
      (url, init) => {
        calls.push({ url: url instanceof URL ? url.href : (url as string), init });
        return Promise.resolve(
          Response.json({
            outcome: 'edited',
            number: 7,
            url: 'https://github.com/acme/one/pull/7',
            title: 'New title',
            draft: false,
          }),
        );
      },
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(`http://server.test/api/runner/sessions/${SESSION}/pull-request`);
    expect(calls[0]?.init?.method).toBe('PATCH');
    expect(JSON.parse(calls[0]?.init?.body as string)).toEqual({
      title: 'New title',
      draft: false,
    });
    expect(answer).toEqual({
      exitCode: 0,
      stdout: 'Pull request #7 updated: New title\nhttps://github.com/acme/one/pull/7\n',
      stderr: '',
    });
  });

  it('says why nothing changed', async () => {
    expect(
      editAnswer({ outcome: 'refused', code: 'not_own', message: 'Only the session’s own.' }),
    ).toEqual({
      exitCode: 1,
      stdout: '',
      stderr: 'The pull request was not changed (not_own): Only the session’s own.\n',
    });
    expect(
      editAnswer({
        outcome: 'refused',
        code: 'partial',
        message: 'The title and description were changed, but not the draft state: 502.',
      }).stderr,
    ).toBe(
      'The pull request was changed in part: The title and description were changed, but not the draft state: 502.\n',
    );
    const failed = await runPullRequestEditTool(
      endpoint,
      SESSION,
      { draft: true },
      new AbortController().signal,
      () => Promise.reject(new Error('down')),
    );
    expect(failed.exitCode).toBe(1);
    expect(failed.stderr).toContain('the server did not answer');
  });
});
