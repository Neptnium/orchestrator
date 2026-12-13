import type { HostedSandboxMessage, RunnerMessage, ServerMessage } from '@app/protocol';

type Reply = Extract<ServerMessage, { type: 'agent_host.sandbox_reply' }>;
type Step = Reply['step'];

/** Outstanding mailbox requests on the sandbox runner's connection. */
export class HostedSandboxChannel {
  private readonly pending = new Map<string, (reply: Step) => void>();

  constructor(private readonly send: (frame: RunnerMessage) => boolean) {}

  /**
   * Sends a single request on behalf of a turn and waits for the gateway.
   *
   * @param request - The turn's next mailbox operation.
   * @param signal - Cancelled when the local turn ends.
   * @returns The next host step, or null while it is outstanding.
   */
  exchange(request: HostedSandboxMessage, signal: AbortSignal): Promise<Step> {
    signal.throwIfAborted();
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(3000)]);
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        timeout.removeEventListener('abort', failed);
        this.pending.delete(request.turnId);
      };
      const failed = () => {
        cleanup();
        reject(new Error('Agent host gateway did not answer the sandbox'));
      };
      timeout.addEventListener('abort', failed, { once: true });
      this.pending.set(request.turnId, (step) => {
        cleanup();
        resolve(step);
      });
      if (!this.send({ type: 'agent_host.sandbox', request })) failed();
    });
  }

  /**
   * Delivers the gateway's reply to the local driver.
   *
   * @param reply - Validated message from the server.
   */
  receive(reply: Reply): void {
    this.pending.get(reply.turnId)?.(reply.step);
  }

  /**
   * Retires the mailbox when a turn completes or is cancelled.
   *
   * @param sessionId - Session owning the mailbox.
   * @param turnId - Mailbox id.
   */
  close(sessionId: string, turnId: string): void {
    this.send({ type: 'agent_host.sandbox', request: { action: 'close', sessionId, turnId } });
  }

  /** Fails outstanding exchanges on a disconnected socket. */
  disconnect(): void {
    for (const resolve of this.pending.values()) resolve({ kind: 'failed' });
  }
}
