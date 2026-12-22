import {
  runnerPullRequestEditPath,
  type RunnerPullRequestEdit,
  type RunnerPullRequestEditOutcome,
  RunnerPullRequestEditOutcomeSchema,
} from '@app/protocol';
import { PULL_REQUEST_ANSWER_WAIT_MS, type ToolResponse } from './tool-protocol.js';

/*
 * The runner's side of `gh pr edit`, `gh pr ready` and `glab mr update`:
 * sends the agent's edit of its own pull request to the server with the
 * runner's token. The server checks that the pull request is the session's
 * and that the session may open one, changes it with the connection's
 * write access and records the audit event; this only relays its answer.
 */

/** Attempts when the server does not answer: an edit is idempotent. */
const MAX_ATTEMPTS = 2;

/**
 * Sends the agent's edit of its pull request and turns the server's answer
 * into what the CLI prints: the pull request's URL on standard output, the
 * reason on standard error when nothing changed.
 *
 * @param endpoint - Server base URL and the runner's token.
 * @param sessionId - The agent's session.
 * @param edit - What to change.
 * @param disconnected - Aborts when the tool's connection closes.
 * @param fetchImpl - `fetch`, replaced in tests.
 * @returns Exit code 0 edited, 1 refused or failed.
 */
export async function runPullRequestEditTool(
  endpoint: { serverUrl: string; token: string },
  sessionId: string,
  edit: RunnerPullRequestEdit,
  disconnected: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<ToolResponse> {
  const signal = AbortSignal.any([
    disconnected,
    AbortSignal.timeout(PULL_REQUEST_ANSWER_WAIT_MS - 1000),
  ]);
  const fail = (message: string): ToolResponse => ({
    exitCode: 1,
    stdout: '',
    stderr: `The pull request was not changed: ${message}\n`,
  });
  for (let attempt = 1; ; attempt += 1) {
    let response: Response;
    try {
      response = await fetchImpl(`${endpoint.serverUrl}${runnerPullRequestEditPath(sessionId)}`, {
        method: 'PATCH',
        headers: {
          authorization: `Bearer ${endpoint.token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(edit),
        redirect: 'error',
        cache: 'no-store',
        signal,
      });
    } catch {
      if (attempt >= MAX_ATTEMPTS || signal.aborted) {
        return fail('the server did not answer. Check the pull request before trying again.');
      }
      continue;
    }
    const payload: unknown = await response.json().catch(() => null);
    if (!response.ok) {
      const message = (payload as { message?: unknown } | null)?.message;
      return fail(
        typeof message === 'string'
          ? message
          : `the server answered HTTP ${String(response.status)}.`,
      );
    }
    const parsed = RunnerPullRequestEditOutcomeSchema.safeParse(payload);
    if (!parsed.success) return fail('the server answered something this runner cannot read.');
    return editAnswer(parsed.data);
  }
}

/**
 * Writes what the CLI prints for the server's answer.
 *
 * @param outcome - The server's answer.
 * @returns Exit code and text.
 */
export function editAnswer(outcome: RunnerPullRequestEditOutcome): ToolResponse {
  if (outcome.outcome === 'refused' && outcome.code === 'partial') {
    return {
      exitCode: 1,
      stdout: '',
      stderr: `The pull request was changed in part: ${outcome.message}\n`,
    };
  }
  if (outcome.outcome === 'refused') {
    return {
      exitCode: 1,
      stdout: '',
      stderr: `The pull request was not changed (${outcome.code}): ${outcome.message}\n`,
    };
  }
  return {
    exitCode: 0,
    stdout: `Pull request #${String(outcome.number)}${outcome.draft ? ' (draft)' : ''} updated: ${outcome.title}\n${outcome.url}\n`,
    stderr: '',
  };
}
