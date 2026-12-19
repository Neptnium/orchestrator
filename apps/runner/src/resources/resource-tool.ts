import { setTimeout as sleep } from 'node:timers/promises';
import {
  formatSandboxCompute,
  RunnerResourceStatusSchema,
  runnerResourcesPath,
  type ResourceRequestInput,
  type RunnerResourceStatus,
  type SandboxComputeLimits,
} from '@app/protocol';
import { RESOURCE_TOOL_WAIT_MS, type ToolResponse } from '../tools/tool-protocol.js';

function limitText(limits: SandboxComputeLimits | null): string {
  return limits === null
    ? 'Sandbox limits are unavailable.'
    : // The same text as the timeline's resource card (`1 vCPU · 512 MiB`).
      `Granted limits: ${formatSandboxCompute(limits)}.`;
}

/**
 * Submits or reads a request over the runner's authenticated connection and awaits the decision.
 * @param endpoint - Runner server origin and token, retained in the runner.
 * @param sessionId - Session that opened the tool socket.
 * @param input - Desired limits, or undefined for status.
 * @param disconnected - Aborted when the command closes its socket.
 * @returns Output and exit status for the command.
 */
export async function runResourceTool(
  endpoint: { serverUrl: string; token: string },
  sessionId: string,
  input: ResourceRequestInput | undefined,
  disconnected: AbortSignal,
): Promise<ToolResponse> {
  const signal = AbortSignal.any([disconnected, AbortSignal.timeout(RESOURCE_TOOL_WAIT_MS - 1000)]);
  const url = `${endpoint.serverUrl}${runnerResourcesPath(sessionId)}`;
  const headers = { authorization: `Bearer ${endpoint.token}`, 'content-type': 'application/json' };
  const submit = input === undefined ? undefined : JSON.stringify(input);
  const fail = (message: string): ToolResponse => ({
    exitCode: 1,
    stdout: '',
    stderr: `orch-resources: ${message}\n`,
  });
  async function read(url: string, body?: string): Promise<RunnerResourceStatus> {
    for (let attempt = 0; ; attempt++) {
      let response: Response;
      try {
        response = await fetch(url, {
          method: body === undefined ? 'GET' : 'POST',
          headers,
          body,
          redirect: 'error',
          cache: 'no-store',
          signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
        });
      } catch {
        if (attempt === 2 || signal.aborted) throw new Error('The server could not be reached.');
        await sleep(500, undefined, { signal });
        continue;
      }
      if (response.status >= 500 && attempt < 2) {
        await response.body?.cancel();
        await sleep(500, undefined, { signal });
        continue;
      }
      const payload: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        const message = (payload as { message?: unknown } | null)?.message;
        throw new Error(
          typeof message === 'string'
            ? message
            : `The server returned HTTP ${String(response.status)}.`,
        );
      }
      return RunnerResourceStatusSchema.parse(payload);
    }
  }
  try {
    let status = await read(url, submit);
    if (input === undefined)
      return { exitCode: 0, stdout: `${limitText(status.limits)}\n`, stderr: '' };
    if (status.request === null) return fail('The server returned no resource request.');
    const poll = `${url}?requestId=${encodeURIComponent(status.request.id)}`;
    while (status.request?.state === 'pending' || status.request?.state === 'applying') {
      await sleep(1000, undefined, { signal });
      status = await read(poll);
    }
    const result = status.request;
    if (result === null) return fail('The server no longer has the request.');
    return {
      exitCode: result.state === 'approved' ? 0 : 1,
      stdout: `${result.state}: ${result.message ?? ''}\n${limitText(status.limits)}\n`,
      stderr: '',
    };
  } catch (error) {
    return fail(
      signal.aborted
        ? 'Stopped waiting for the resource request.'
        : error instanceof Error
          ? error.message
          : 'The runner could not read the resource status.',
    );
  }
}
