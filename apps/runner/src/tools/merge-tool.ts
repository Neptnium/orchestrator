import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  type MergeMethod,
  runnerMergePath,
  type RunnerMergeOutcome,
  RunnerMergeOutcomeSchema,
} from '@app/protocol';
import {
  MERGE_TOOL_NAME,
  MERGE_TOOL_WAIT_MS,
  TOOL_EXIT_PENDING,
  type ToolResponse,
} from './tool-protocol.js';

/*
 * The runner's side of `orch-merge`: sends the agent's merge command to the
 * server with the runner's token. The server decides by the project's
 * "Agent merges" setting; this only relays its answer.
 */

/** How many times in a row the server may be unreachable before the tool gives up. */
const MAX_UNREACHABLE = 3;

/** How long the tool waits before asking again about a merge still running, in milliseconds. */
const IN_PROGRESS_POLL_MS = 1000;

/**
 * Sends the agent's merge command to the server and turns its answer into
 * what `orch-merge` prints.
 *
 * @remarks
 * Every attempt carries the same idempotency key, and the server answers a
 * key it has seen with that key's outcome (the merge it made, the request it
 * recorded), or `merge_in_progress` while that merge runs. So a request
 * whose answer was lost is sent again, and a running merge is asked about
 * again until it ends: the agent never reads "already merged" for its own
 * merge. When the server stays unreachable, the tool says it cannot tell
 * whether the merge happened. A 5xx answer is reported as it is.
 *
 * @param endpoint - Server base URL and the runner's token.
 * @param sessionId - The agent's session.
 * @param input - Optional method and expected head.
 * @param disconnected - Aborts when the tool's connection closes.
 * @param fetchImpl - `fetch`, replaced in tests.
 * @param wait - Waits between attempts, replaced in tests.
 * @returns Exit code 0 merged, 3 pending, 1 refused or failed.
 */
export async function runMergeTool(
  endpoint: { serverUrl: string; token: string },
  sessionId: string,
  input: { method?: MergeMethod; expectedHeadSha?: string },
  disconnected: AbortSignal,
  fetchImpl: typeof fetch = fetch,
  wait: (ms: number, signal: AbortSignal) => Promise<unknown> = (ms, signal) =>
    sleep(ms, undefined, { signal }).catch(() => undefined),
): Promise<ToolResponse> {
  const signal = AbortSignal.any([disconnected, AbortSignal.timeout(MERGE_TOOL_WAIT_MS - 1000)]);
  const body = JSON.stringify({ id: randomUUID(), ...input });
  const fail = (message: string): ToolResponse => ({
    exitCode: 1,
    stdout: '',
    stderr: `${MERGE_TOOL_NAME}: ${message}\n`,
  });
  let unreachable = 0;
  let sent = false;
  for (;;) {
    let response: Response;
    try {
      response = await fetchImpl(`${endpoint.serverUrl}${runnerMergePath(sessionId)}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${endpoint.token}`,
          'content-type': 'application/json',
        },
        body,
        redirect: 'error',
        cache: 'no-store',
        signal,
      });
    } catch {
      unreachable += 1;
      sent = true;
      if (unreachable >= MAX_UNREACHABLE || signal.aborted) {
        return fail(
          'could not tell whether the merge happened: the server did not answer. Check the pull request before running the command again.',
        );
      }
      await wait(500 * unreachable, signal);
      continue;
    }
    unreachable = 0;
    const payload: unknown = await response.json().catch(() => null);
    if (!response.ok) {
      const message = (payload as { message?: unknown } | null)?.message;
      return fail(
        typeof message === 'string'
          ? message
          : `the server answered HTTP ${String(response.status)}.`,
      );
    }
    const parsed = RunnerMergeOutcomeSchema.safeParse(payload);
    if (!parsed.success) return fail('the server answered something this runner cannot read.');
    if (parsed.data.code === 'merge_in_progress') {
      if (signal.aborted) {
        return fail(
          sent
            ? 'could not tell whether the merge happened: it was still running. Check the pull request before running the command again.'
            : parsed.data.message,
        );
      }
      sent = true;
      await wait(IN_PROGRESS_POLL_MS, signal);
      continue;
    }
    return toolAnswer(parsed.data);
  }
}

/**
 * Writes what `orch-merge` prints for the server's answer.
 *
 * @param outcome - The server's answer.
 * @returns Exit code and text.
 */
export function toolAnswer(outcome: RunnerMergeOutcome): ToolResponse {
  switch (outcome.outcome) {
    case 'merged':
      return {
        exitCode: 0,
        stdout: `merged: ${outcome.message}${outcome.sha === null ? '' : ` Merge commit ${outcome.sha}.`}\n`,
        stderr: '',
      };
    case 'pending':
      return { exitCode: TOOL_EXIT_PENDING, stdout: `pending: ${outcome.message}\n`, stderr: '' };
    case 'refused':
      return {
        exitCode: 1,
        stdout: '',
        stderr: `${MERGE_TOOL_NAME}: refused${outcome.code === null ? '' : ` (${outcome.code})`}: ${outcome.message}\n`,
      };
  }
}
