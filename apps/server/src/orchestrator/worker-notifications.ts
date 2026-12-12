/** Injection token of the configured {@link WorkerWaitNotifications}. */
export const WORKER_WAIT_NOTIFICATIONS = Symbol('WORKER_WAIT_NOTIFICATIONS');

/** The permission request that makes a worker wait for the user. */
export interface WorkerPermissionWait {
  /** The worker session that waits. */
  workerSessionId: string;
  /** The user who owns the worker, the recipient of its notifications. */
  ownerId: string;
  /** Turn of the permission request. */
  turnId: string;
  /** Id of the permission request, as in its `permission.requested`. */
  requestId: string;
}

/**
 * What the waiting-worker link needs from the notification backend: the
 * user's `needs_input` notification about a worker that waits, so the line
 * in the orchestrator's chat can name it (`worker_waiting.notificationId`)
 * and the app can mark it read when the user follows the line.
 *
 * @remarks
 * A narrow interface on purpose: the notification backend creates that
 * notification for any session whose activity becomes `needs_input`, in the
 * transaction of the event, so this side only has to find it. Called after
 * that transaction committed.
 */
export interface WorkerWaitNotifications {
  /**
   * Finds the user's `needs_input` notification about a permission request
   * of a worker.
   *
   * @param wait - The worker and the permission request it waits on.
   * @returns The notification's id, or null when there is none.
   */
  needsInputNotificationId(wait: WorkerPermissionWait): Promise<string | null>;
}

/**
 * The implementation without a notification backend: there is no
 * notification to name, so every `worker_waiting` prompt carries
 * `notificationId: null`.
 */
export class NoWorkerWaitNotifications implements WorkerWaitNotifications {
  /**
   * Answers that the wait has no notification.
   *
   * @returns Always null.
   */
  needsInputNotificationId(): Promise<string | null> {
    return Promise.resolve(null);
  }
}
