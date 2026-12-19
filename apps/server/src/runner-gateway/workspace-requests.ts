import { randomUUID } from 'node:crypto';
import { Buffer } from 'node:buffer';
import {
  MAX_WORKSPACE_ERROR_MESSAGE_LENGTH,
  MAX_WORKSPACE_PATCH_BYTES,
  MAX_WORKSPACE_REQUESTS_IN_FLIGHT,
  WORKSPACE_RPC_TIMEOUT_MS,
  type WorkspaceRequestMessage,
  type WorkspaceRequest,
  type WorkspaceResponseMessage,
  type WorkspaceRpcResult,
} from '@app/protocol';
import { secrets } from '../common/secrets.js';

const unavailable = {
  status: 'error',
  error: { code: 'runner_unavailable', message: 'No connected runner for this session' },
} as const satisfies WorkspaceRpcResult;
const internal = {
  status: 'error',
  error: { code: 'internal', message: 'Runner returned an invalid workspace response' },
} as const satisfies WorkspaceRpcResult;

type Pending = {
  sessionId: string;
  request: WorkspaceRequest;
  timer: NodeJS.Timeout;
  resolve: (result: WorkspaceRpcResult) => void;
};

function redact(request: WorkspaceRequest, result: WorkspaceRpcResult): WorkspaceRpcResult {
  if (result.status === 'error') {
    return {
      status: 'error',
      error: {
        ...result.error,
        message: secrets.redact(result.error.message).slice(0, MAX_WORKSPACE_ERROR_MESSAGE_LENGTH),
      },
    };
  }
  const { response } = result;
  if (response.op !== request.op) return internal;
  if (
    'repository' in response &&
    (!('repository' in request) || response.repository !== request.repository)
  )
    return internal;
  if ('path' in response && (!('path' in request) || response.path !== request.path))
    return internal;

  switch (response.op) {
    case 'list':
      return {
        status: 'ok',
        response: {
          ...response,
          entries: response.entries.filter(({ name }) => {
            const path = response.path === '' ? name : response.path + '/' + name;
            return secrets.redact(path) === path;
          }),
        },
      };
    case 'read': {
      if (request.op !== 'read' || response.content === null) return result;
      if (Buffer.byteLength(response.content) > request.maxBytes) return internal;
      const clean = response.truncated
        ? secrets.redactPartialTail(response.content)
        : secrets.redact(response.content);
      const bytes = Buffer.from(clean);
      const truncated = bytes.length > request.maxBytes;
      return {
        status: 'ok',
        response: {
          ...response,
          truncated: response.truncated || truncated,
          content: new TextDecoder('utf-8', { ignoreBOM: true }).decode(
            bytes.subarray(0, request.maxBytes),
            {
              stream: truncated,
            },
          ),
        },
      };
    }
    case 'review_commits':
      return {
        status: 'ok',
        response: {
          ...response,
          commits: response.commits.map((commit) => ({
            ...commit,
            subject: secrets.redact(commit.subject).slice(0, 512),
          })),
        },
      };
    case 'review_changes':
      return {
        status: 'ok',
        response: {
          ...response,
          files: response.files.filter(
            ({ path, previousPath }) =>
              secrets.redact(path) === path &&
              (previousPath === null || secrets.redact(previousPath) === previousPath),
          ),
        },
      };
    case 'review_patch': {
      if (response.patch === null) return result;
      if (Buffer.byteLength(response.patch) > MAX_WORKSPACE_PATCH_BYTES) return internal;
      const patch = secrets.redact(response.patch);
      return {
        status: 'ok',
        response:
          Buffer.byteLength(patch) > MAX_WORKSPACE_PATCH_BYTES
            ? { ...response, kind: 'too_large', patch: null }
            : { ...response, patch },
      };
    }
    case 'git_summary':
      return {
        status: 'ok',
        response: {
          ...response,
          branch: response.branch === null ? null : secrets.redact(response.branch),
          upstream: response.upstream === null ? null : secrets.redact(response.upstream),
        },
      };
  }
}

/** Tracks only the workspace requests waiting on one runner socket. */
export class WorkspaceRequests {
  private readonly pending = new Map<string, Pending>();

  /**
   * Sends a request once and waits for its reply, the timeout, or disconnection.
   *
   * @param sessionId - Session already authorized by the HTTP route.
   * @param request - Validated workspace request.
   * @param send - Writes the request and reports any transport error.
   * @returns The correlated result.
   */
  request(
    sessionId: string,
    request: WorkspaceRequest,
    send: (message: WorkspaceRequestMessage, onError: () => void) => void,
  ): Promise<WorkspaceRpcResult> {
    if (this.pending.size >= MAX_WORKSPACE_REQUESTS_IN_FLIGHT) {
      return Promise.resolve({
        status: 'error',
        error: { code: 'busy', message: 'Too many workspace requests in progress' },
      });
    }
    const requestId = randomUUID();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.settle(requestId, {
          status: 'error',
          error: {
            code: 'timeout',
            message: 'Runner did not answer the workspace request in time',
          },
        });
      }, WORKSPACE_RPC_TIMEOUT_MS);
      this.pending.set(requestId, { sessionId, request, resolve, timer });
      const onError = (): void => {
        this.settle(requestId, unavailable);
      };
      try {
        send({ type: 'workspace.request', requestId, sessionId, request }, onError);
      } catch {
        onError();
      }
    });
  }

  /**
   * Settles the matching request. Old and unsolicited replies are ignored.
   *
   * @param message - A validated reply from the same runner socket.
   */
  receive(message: WorkspaceResponseMessage): void {
    const pending = this.pending.get(message.requestId);
    if (pending?.sessionId !== message.sessionId) return;
    this.settle(message.requestId, redact(pending.request, message.result));
  }

  /** Fails outstanding requests immediately when the runner connection is lost. */
  close(): void {
    for (const id of this.pending.keys()) this.settle(id, unavailable);
  }

  private settle(id: string, result: WorkspaceRpcResult): void {
    const pending = this.pending.get(id);
    if (pending === undefined) return;
    this.pending.delete(id);
    clearTimeout(pending.timer);
    pending.resolve(result);
  }
}
