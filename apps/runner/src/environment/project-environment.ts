import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  environmentLength,
  MAX_ENV_TOTAL_LENGTH,
  MAX_PROJECT_MCP_CONFIG_LENGTH,
  type ProjectMcpServer,
  MAX_RUNNER_ENVIRONMENT_ATTEMPTS,
  RUNNER_ENVIRONMENT_TIMEOUT_MS,
  RunnerEnvironmentErrorSchema,
  RunnerProjectEnvironmentResponseSchema,
  RUNNER_ENVIRONMENT_HTTP_STATUS,
  runnerEnvironmentPath,
} from '@app/protocol';
import { secrets } from '../secrets.js';

/** Connection details of the runner's HTTP environment route. */
export interface EnvironmentEndpoint {
  serverUrl: string;
  runnerToken: string;
}

/** In-memory project settings fetched with the session's project environment. */
export interface ProjectEnvironment {
  /** Project environment variable values, registered for redaction. */
  variables: Record<string, string>;
  /** MCP declarations containing references to these variables. */
  mcpServers: ProjectMcpServer[];
}

/** A project MCP policy denied the environment; retrying cannot start this session. */
export class ProjectEnvironmentPolicyRefusal extends Error {
  override readonly name = 'ProjectEnvironmentPolicyRefusal';
}

/** Largest JSON response, allowing six escaped bytes per character and space for the envelope. */
const MAX_RESPONSE_BYTES = (MAX_ENV_TOTAL_LENGTH + MAX_PROJECT_MCP_CONFIG_LENGTH) * 6 + 16 * 1024;

/** Delay before the first retry, doubled for subsequent retries. */
const INITIAL_RETRY_DELAY_MS = 1_000;

/** A typed startup failure received from the server's environment route. */
export class EnvironmentDeliveryError extends Error {
  /**
   * Builds a user-facing message from a validated error code.
   *
   * @param code - Why the server could not deliver the environment.
   */
  constructor(code: 'secret_unavailable' | 'environment_limit') {
    super(
      code === 'secret_unavailable'
        ? 'Could not start the session because an external environment secret is unavailable'
        : 'Could not start the session because its effective environment exceeds the sandbox limits',
    );
  }
}

/**
 * Fetches one in-memory snapshot for scripts and the agent. Only the routing
 * response of a server predating the endpoint implies an empty environment.
 *
 * @param endpoint - Server URL and runner bearer token.
 * @param sessionId - Session being started.
 * @param signal - Aborted by detach or runner shutdown.
 * @param allowMissingRoute - Whether this session can come from an older server.
 * @returns The project environment snapshot, with values registered for redaction, or null when unavailable.
 * @throws EnvironmentDeliveryError when a correlated external secret or quota failure persists.
 * @throws ProjectEnvironmentPolicyRefusal when project MCP settings violate policy.
 */
export async function fetchProjectEnvironment(
  endpoint: EnvironmentEndpoint,
  sessionId: string,
  signal: AbortSignal,
  allowMissingRoute: boolean,
): Promise<ProjectEnvironment | null> {
  const path = runnerEnvironmentPath(sessionId);
  let failure: EnvironmentDeliveryError | null = null;
  for (let attempt = 0; attempt < MAX_RUNNER_ENVIRONMENT_ATTEMPTS && !signal.aborted; attempt++) {
    try {
      if (attempt > 0) {
        await delay(INITIAL_RETRY_DELAY_MS * 2 ** (attempt - 1), undefined, { signal });
        signal.throwIfAborted();
      }
      const requestId = randomUUID();
      const response = await fetch(`${endpoint.serverUrl}${path}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${endpoint.runnerToken}`,
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify({ requestId, includeMcp: true }),
        cache: 'no-store',
        redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(RUNNER_ENVIRONMENT_TIMEOUT_MS)]),
      });
      if (
        response.status === RUNNER_ENVIRONMENT_HTTP_STATUS.secret_unavailable ||
        response.status === RUNNER_ENVIRONMENT_HTTP_STATUS.environment_limit
      ) {
        const error = RunnerEnvironmentErrorSchema.safeParse(await readResponse(response));
        if (
          error.success &&
          error.data.requestId === requestId &&
          error.data.statusCode === response.status
        ) {
          const { code } = error.data;
          if (
            (code === 'secret_unavailable' || code === 'environment_limit') &&
            RUNNER_ENVIRONMENT_HTTP_STATUS[code] === response.status
          ) {
            failure = new EnvironmentDeliveryError(code);
            if (code === 'environment_limit') break;
          }
        }
        continue;
      }
      if (response.status !== 200 && response.status !== 404 && response.status !== 403) {
        await response.body?.cancel();
        continue;
      }

      const body = await readResponse(response);
      signal.throwIfAborted();
      if (response.status === 403) {
        const refusal = RunnerEnvironmentErrorSchema.safeParse(body);
        if (
          refusal.success &&
          refusal.data.code === 'policy_violation' &&
          refusal.data.requestId === requestId
        ) {
          throw new ProjectEnvironmentPolicyRefusal(refusal.data.message);
        }
        continue;
      }
      if (response.status === 404) {
        // Nest's default routing error. The new route has its own error body
        // with a code, including when the runner cannot see the session.
        if (allowMissingRoute && isMissingRoute(body, path))
          return { variables: {}, mcpServers: [] };
        continue;
      }

      const parsed = RunnerProjectEnvironmentResponseSchema.safeParse(body);
      if (!parsed.success) continue;
      const { variables } = parsed.data;
      for (const { value } of variables) secrets.add(value);
      if (
        parsed.data.requestId !== requestId ||
        environmentLength(variables) > MAX_ENV_TOTAL_LENGTH
      )
        continue;
      return {
        variables: Object.fromEntries(
          variables.filter(({ value }) => value !== '').map(({ name, value }) => [name, value]),
        ),
        mcpServers: parsed.data.mcpServers ?? [],
      };
    } catch (error) {
      if (error instanceof ProjectEnvironmentPolicyRefusal) throw error;
      // A transport or JSON error can include the response. Keep it in memory.
    }
  }
  if (failure !== null && !signal.aborted) throw failure;
  return null;
}

/**
 * Reads a bounded JSON response, including when the server omits
 * Content-Length.
 *
 * @param response - A runner route's HTTP response.
 * @param maxBytes - Largest body accepted; the environment's bound by default.
 * @returns Its parsed JSON, or null when the response is absent or too large.
 * @throws SyntaxError when the body is not JSON.
 */
export async function readResponse(
  response: Response,
  maxBytes = MAX_RESPONSE_BYTES,
): Promise<unknown> {
  if (response.body === null) return null;
  let bytes = 0;
  const chunks: Buffer[] = [];
  const reader = (response.body as ReadableStream<Uint8Array>).getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
}

/**
 * Identifies a server's default response to a route it does not have (a
 * server older than the route).
 *
 * @param body - Parsed response, kept in memory.
 * @param path - The route asked.
 * @returns Whether the server itself has no such handler.
 */
export function isMissingRoute(body: unknown, path: string): boolean {
  if (typeof body !== 'object' || body === null || 'code' in body) return false;
  return (
    'statusCode' in body &&
    body.statusCode === 404 &&
    'message' in body &&
    body.message === `Cannot POST ${path}`
  );
}
