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

/** How many times a merge command is sent when the server cannot be reached. */
const MAX_ATTEMPTS = 3;

/**
 * Sends the agent's merge command to the server and turns its answer into
 * what `orch-merge` prints.
 *
 * @remarks
 * One idempotency key for every attempt. Only a request that never reached
 * the server is sent again: a 5xx answer may follow a merge, so it is
 * reported, not repeated.
 *
 * @param endpoint - Server base URL and the runner's token.
 * @param sessionId - The agent's session.
 * @param input - Optional method and expected head.
 * @param disconnected - Aborts when the tool's connection closes.
 * @param fetchImpl - `fetch`, replaced in tests.
 * @returns Exit code 0 merged, 3 pending, 1 refused or failed.
 */
export async function runMergeTool(
  endpoint: { serverUrl: string; token: string },
  sessionId: string,
  input: { method?: MergeMethod; expectedHeadSha?: string },
  disconnected: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<ToolResponse> {
  const signal = AbortSignal.any([disconnected, AbortSignal.timeout(MERGE_TOOL_WAIT_MS - 1000)]);
  const body = JSON.stringify({ id: randomUUID(), ...input });
  const fail = (message: string): ToolResponse => ({
    exitCode: 1,
    stdout: '',
    stderr: `${MERGE_TOOL_NAME}: ${message}\n`,
  });
  for (let attempt = 1; ; attempt++) {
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
      if (attempt === MAX_ATTEMPTS || signal.aborted) {
        return fail('the server could not be reached. Try again later.');
      }
      await sleep(500 * attempt, undefined, { signal }).catch(() => undefined);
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
    const parsed = RunnerMergeOutcomeSchema.safeParse(payload);
    if (!parsed.success) return fail('the server answered something this runner cannot read.');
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
