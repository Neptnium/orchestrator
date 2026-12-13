import type { IncomingHttpHeaders } from 'node:http';
import { Inject, Injectable } from '@nestjs/common';
import type { Request } from 'express';
import { JsonLogger, LOGGER } from '../common/logger.js';
import { RunnerGateway } from '../runner-gateway/runner-gateway.js';
import { type ForwardedResponse, forwardRequest, wasForwarded } from './forwarding.js';
import { ServerInstances } from './server-instances.service.js';

/**
 * Sends a request that needs a session's runner to the server holding the
 * runner's WebSocket, when that is another server.
 *
 * @remarks
 * Previews of the workspace and the live browser are requests to the runner
 * itself, which only the server holding its socket can make. A request that
 * reaches another server, already authorized there, is forwarded as it was
 * received (`forwardRequest`), and authorized again by the server that holds
 * the runner. A request is forwarded at most once; when the other server
 * cannot be reached, the caller answers as before (`runner_unavailable`).
 */
@Injectable()
export class RunnerForwarding {
  private readonly logger: JsonLogger;

  constructor(
    @Inject(RunnerGateway) private readonly gateway: RunnerGateway,
    @Inject(ServerInstances) private readonly servers: ServerInstances,
    @Inject(LOGGER) logger: JsonLogger,
  ) {
    this.logger = logger.child('forwarding');
  }

  /** This server's id, sent with what it forwards. */
  get serverId(): string {
    return this.servers.id;
  }

  /**
   * Finds the server to forward a request about a sandbox's runner to.
   *
   * @param headers - Headers of the request received.
   * @param sandboxId - The session's sandbox, or null.
   * @param preview - Resolve the preview listener.
   * @returns The other server's base URL, or null to answer here: the runner
   *   is connected here or nowhere, or the request was already forwarded.
   */
  async target(
    headers: IncomingHttpHeaders,
    sandboxId: string | null,
    preview = false,
  ): Promise<string | null> {
    if (sandboxId === null || wasForwarded(headers) || this.gateway.linkOf(sandboxId) !== null) {
      return null;
    }
    return this.servers.runnerServer(sandboxId, preview);
  }

  /**
   * Forwards a request to the server holding the runner, when that is
   * another server.
   *
   * @param request - The request received, already authorized here.
   * @param sandboxId - The session's sandbox, or null.
   * @param body - Its parsed JSON body, or undefined.
   * @returns The other server's answer, or null to answer here.
   */
  async forward(
    request: Request,
    sandboxId: string | null,
    body?: unknown,
  ): Promise<ForwardedResponse | null> {
    const target = await this.target(request.headers, sandboxId);
    if (target === null) return null;
    try {
      return await forwardRequest(target, request, request.originalUrl, body, this.servers.id);
    } catch (error) {
      this.logger.warn('could not forward a request to the server holding the runner', {
        sandboxId,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }
}
