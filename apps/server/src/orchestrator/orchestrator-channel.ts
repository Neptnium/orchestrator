import {
  IdSchema,
  MAX_ORCHESTRATOR_REQUESTS_IN_FLIGHT,
  type OrchestratorRequestMessage,
  type OrchestratorResponseMessage,
  type OrchestratorToolResult,
  OrchestratorToolRequestSchema,
} from '@app/protocol';
import { z } from 'zod';
import { type OrchestratorToolsService, toolFailure } from './orchestrator-tools.service.js';

/** Sends an `orchestrator.response` on the connection a request arrived on. */
export type SendOrchestratorResponse = (response: OrchestratorResponseMessage) => void;

/** What identifies a request whose body may not parse: enough to answer it. */
const EnvelopeSchema = z.object({
  type: z.literal('orchestrator.request'),
  requestId: IdSchema,
  sessionId: IdSchema,
  // Absent too: a request without a body is still a request to answer.
  request: z.unknown().optional(),
});

/**
 * The orchestrator requests of one runner connection.
 *
 * @remarks
 * Connection-scoped state only (a count, and the turn of creations): losing
 * it loses nothing. Requests are served beside the connection's message
 * queue, not in it, so a worker being created never delays the events of the
 * same runner; at most `MAX_ORCHESTRATOR_REQUESTS_IN_FLIGHT` at once, one
 * more is answered `busy` at once.
 *
 * Creations of one connection take turns here. The database serialises
 * every creation anyway (one lock); waiting in memory instead, a queued
 * creation does not hold a pooled connection, so an agent that asks for
 * eight workers at once leaves the pool to everything else.
 */
export class OrchestratorChannel {
  private inFlight = 0;
  /** Settles when the creations started so far on this connection are done. */
  private creating: Promise<unknown> = Promise.resolve();

  /**
   * Creates the channel of one runner connection.
   *
   * @param tools - Serves the requests.
   * @param sandboxId - Sandbox of the connection, from the runner's token.
   */
  constructor(
    private readonly tools: OrchestratorToolsService,
    private readonly sandboxId: string,
  ) {}

  /**
   * Starts serving a request and answers it when done. Returns at once and
   * never throws.
   *
   * @param message - The validated `orchestrator.request`.
   * @param send - Writes the response; a closed connection drops it (the
   *   runner then repeats the request with the same id).
   */
  receive(message: OrchestratorRequestMessage, send: SendOrchestratorResponse): void {
    const answer = (result: OrchestratorToolResult): void => {
      try {
        send({
          type: 'orchestrator.response',
          requestId: message.requestId,
          sessionId: message.sessionId,
          result,
        });
      } catch {
        // The socket closed between the check and the write.
      }
    };
    if (this.inFlight >= MAX_ORCHESTRATOR_REQUESTS_IN_FLIGHT) {
      answer(toolFailure('busy'));
      return;
    }
    this.inFlight += 1;
    const serve = (): Promise<OrchestratorToolResult> => this.tools.handle(this.sandboxId, message);
    let served: Promise<OrchestratorToolResult>;
    if (message.request.op === 'create_worker') {
      served = this.creating.then(serve, serve);
      this.creating = served;
    } else {
      served = serve();
    }
    void served.then(answer).finally(() => {
      this.inFlight -= 1;
    });
  }

  /**
   * Answers `invalid_request` to a frame that is an orchestrator request
   * whose `request` does not parse (a text above the limit, an unknown tool,
   * a size out of range).
   *
   * @remarks
   * Such a frame fails the validation of runner messages as a whole, which
   * otherwise closes the connection as a protocol error. A tool call an
   * agent got wrong must fail that call, not cut every session of the
   * sandbox off the server.
   *
   * @param raw - The text frame that failed validation.
   * @param send - Writes the response.
   * @returns True when the frame was answered; false when it is something
   *   else, which the gateway treats as before.
   */
  refuseInvalid(raw: string, send: SendOrchestratorResponse): boolean {
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch {
      return false;
    }
    const envelope = EnvelopeSchema.safeParse(value);
    if (!envelope.success) return false;
    const request = OrchestratorToolRequestSchema.safeParse(envelope.data.request);
    if (request.success) return false;
    // Paths and messages only: never the value that failed.
    const reason = request.error.issues
      .map((issue) =>
        issue.path.length > 0 ? `${issue.path.join('.')}: ${issue.message}` : issue.message,
      )
      .join('; ');
    send({
      type: 'orchestrator.response',
      requestId: envelope.data.requestId,
      sessionId: envelope.data.sessionId,
      result: toolFailure('invalid_request', `The request is not valid: ${reason}`),
    });
    return true;
  }
}
