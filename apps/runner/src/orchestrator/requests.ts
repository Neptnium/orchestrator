import {
  DEFAULT_ORCHESTRATOR_OUTPUT_CHARS,
  MAX_ORCHESTRATOR_REQUESTS_IN_FLIGHT,
  ORCHESTRATOR_REQUEST_TIMEOUT_MS,
  type OrchestratorErrorCode,
  type OrchestratorRequestMessage,
  type OrchestratorResponseMessage,
  type OrchestratorToolResult,
  OrchestratorRequestMessageSchema,
} from '@app/protocol';
import { secrets } from '../secrets.js';

/**
 * Creates a structured refusal from the runner.
 * @param code - The reason for the refusal.
 * @param message - The next step or a description for the agent.
 * @returns A failed tool result.
 */
export function toolError(code: OrchestratorErrorCode, message: string): OrchestratorToolResult {
  return { status: 'error', error: { code, message } };
}

/**
 * Applies the CLI default, redacts free text and validates a local request before it goes on the wire.
 * @param sessionId - Session named on the local socket.
 * @param requestId - The tool call's idempotency key.
 * @param input - Untrusted input from the local socket.
 * @returns The validated request or the protocol validation issues.
 */
export function validateRequest(sessionId: string, requestId: string, input: unknown) {
  const raw = typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : {};
  const request = { ...raw };
  if (request.op === 'read_worker_output' && !('maxChars' in request)) {
    request.maxChars = DEFAULT_ORCHESTRATOR_OUTPUT_CHARS;
  }
  const parsed = OrchestratorRequestMessageSchema.safeParse({
    type: 'orchestrator.request',
    sessionId,
    requestId,
    request,
  });
  if (!parsed.success) return parsed;
  switch (parsed.data.request.op) {
    case 'create_worker': {
      const data = parsed.data.request;
      data.title = secrets.redact(data.title);
      data.prompt = secrets.redact(data.prompt);
      if (data.name !== null) data.name = secrets.redact(data.name);
      if (data.model !== null) data.model = secrets.redact(data.model);
      break;
    }
    case 'message_worker':
      parsed.data.request.text = secrets.redact(parsed.data.request.text);
      break;
  }
  return OrchestratorRequestMessageSchema.safeParse(parsed.data);
}

interface PendingRequest {
  request: OrchestratorRequestMessage['request'];
  answer: Promise<OrchestratorToolResult>;
  settle: (result: OrchestratorToolResult) => void;
}

/** Tracks orchestrator tool calls on the current WebSocket. The server owns durable replay. */
export class OrchestratorRequests {
  private readonly pending = new Map<string, PendingRequest>();

  /**
   * Sends a request once and waits for the server. An identical concurrent retry joins the wait.
   * @param message - A validated request.
   * @param send - Writes to the welcomed connection, or returns false if it is gone.
   * @returns The server answer, a timeout or a disconnect error.
   */
  request(
    message: OrchestratorRequestMessage,
    send: (message: OrchestratorRequestMessage) => boolean,
  ): Promise<OrchestratorToolResult> {
    const { sessionId, requestId, request } = message;
    const key = `${sessionId}/${requestId}`;
    const previous = this.pending.get(key);
    if (previous !== undefined) {
      return JSON.stringify(previous.request) === JSON.stringify(request)
        ? previous.answer
        : Promise.resolve(
            toolError(
              'invalid_request',
              'This request ID is already in use for different arguments.',
            ),
          );
    }
    if (this.pending.size >= MAX_ORCHESTRATOR_REQUESTS_IN_FLIGHT) {
      return Promise.resolve(
        toolError(
          'busy',
          'Too many calls are waiting for the server. Retry with the same request ID.',
        ),
      );
    }
    let resolve!: (result: OrchestratorToolResult) => void;
    const answer = new Promise<OrchestratorToolResult>((done) => {
      resolve = done;
    });
    const settle = (result: OrchestratorToolResult): void => {
      clearTimeout(timer);
      this.pending.delete(key);
      resolve(result);
    };
    const timer = setTimeout(() => {
      settle(
        toolError(
          'timeout',
          'The server did not answer in time. Retry with the same request ID and arguments.',
        ),
      );
    }, ORCHESTRATOR_REQUEST_TIMEOUT_MS);
    this.pending.set(key, { request, settle, answer });
    if (!send(message)) settle(this.unavailable());
    return answer;
  }

  /**
   * Matches a response to a pending call in the same session and checks its operation.
   * @param message - Response validated by the runner connection.
   */
  receive({ sessionId, requestId, result }: OrchestratorResponseMessage): void {
    const call = this.pending.get(`${sessionId}/${requestId}`);
    if (call === undefined) return;
    call.settle(
      result.status === 'ok' && result.response.op !== call.request.op
        ? toolError('internal', 'The server answered a different operation.')
        : result,
    );
  }

  /** Settles all calls on a lost connection without generating new request IDs. */
  disconnect(): void {
    for (const call of this.pending.values()) call.settle(this.unavailable());
  }

  private unavailable(): OrchestratorToolResult {
    return toolError(
      'server_unavailable',
      'The runner has no server connection. Retry with the same request ID and arguments.',
    );
  }
}
