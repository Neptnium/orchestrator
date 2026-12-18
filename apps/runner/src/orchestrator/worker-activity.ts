import { trackSessionPermissions, type EventBody, type WorkerActivityState } from '@app/protocol';

/** Tracks the explicit agent state at its structured event boundaries. */
export class WorkerActivity {
  private readonly permissions = new Set<string>();
  private state: WorkerActivityState | undefined;
  private sent: WorkerActivityState | undefined;
  private waitingForInput = false;
  private exitReason: 'detached' | 'driver_error' | undefined;

  /**
   * Observes an event before it is enqueued into the on-disk buffer.
   * @param event - The next structured event.
   */
  observe(event: EventBody): void {
    trackSessionPermissions(this.permissions, event);
    switch (event.type) {
      case 'session.ready':
        this.state = 'idle';
        this.waitingForInput = false;
        break;
      case 'turn.started':
        this.state = 'active';
        this.waitingForInput = false;
        break;
      case 'permission.requested':
        if (this.state !== 'exited') this.state = 'blocked';
        break;
      case 'permission.resolved':
        if (this.state === 'blocked' && this.permissions.size === 0) this.state = 'active';
        break;
      case 'worker.report':
        this.waitingForInput =
          event.payload.state === 'needs_input' || event.payload.state === 'blocked';
        if (this.state === 'idle' || this.state === 'waiting_input') {
          this.state = this.waitingForInput ? 'waiting_input' : 'idle';
        }
        break;
      case 'turn.completed':
        if (this.state !== 'exited') {
          this.state =
            this.waitingForInput && event.payload.stopReason === 'end_turn'
              ? 'waiting_input'
              : 'idle';
        }
        break;
      case 'agent.error':
        if (event.payload.fatal) {
          this.state = 'exited';
          this.exitReason = 'driver_error';
        }
        break;
      case 'session.detached':
        this.state = 'exited';
        this.exitReason = 'detached';
        break;
      default:
        break;
    }
  }

  /**
   * Takes the next activity transition once the server supports worker updates.
   * @returns A new activity event, or null until the state changes.
   */
  next(): Extract<EventBody, { type: 'worker.activity' }> | null {
    if (this.state === undefined || this.state === this.sent) return null;
    this.sent = this.state;
    return {
      type: 'worker.activity',
      payload: {
        state: this.state,
        ...(this.state === 'exited' && this.exitReason !== undefined
          ? { exitReason: this.exitReason }
          : {}),
      },
    };
  }
}
