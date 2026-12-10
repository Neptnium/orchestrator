import type { BusSignals, BusTopic, EventBus } from './event-bus.js';
import type { JsonLogger } from '../common/logger.js';

type Handler = (message: never) => void;

/**
 * {@link EventBus} for a single server instance: handlers run in-process.
 *
 * @remarks
 * Handlers are called asynchronously (microtask) so a publisher inside a
 * database transaction never runs subscriber code before it returns, and a
 * throwing handler cannot break the publisher.
 */
export class InMemoryEventBus implements EventBus {
  private readonly handlers = new Map<BusTopic, Set<Handler>>();

  /**
   * Creates an empty bus.
   *
   * @param logger - Used to report handler failures.
   */
  constructor(private readonly logger: JsonLogger) {}

  /**
   * Publishes a signal to the local subscribers.
   *
   * @param topic - Signal name.
   * @param message - Signal payload.
   */
  publish<T extends BusTopic>(topic: T, message: BusSignals[T]): void {
    const handlers = this.handlers.get(topic);
    if (handlers === undefined) return;
    for (const handler of [...handlers]) {
      queueMicrotask(() => {
        try {
          (handler as (m: BusSignals[T]) => void)(message);
        } catch (error) {
          this.logger.error('event bus handler failed', { topic, error: String(error) });
        }
      });
    }
  }

  /**
   * Subscribes to a topic.
   *
   * @param topic - Signal name.
   * @param handler - Called for every signal.
   * @returns A function that removes the subscription.
   */
  subscribe<T extends BusTopic>(topic: T, handler: (message: BusSignals[T]) => void): () => void {
    let handlers = this.handlers.get(topic);
    if (handlers === undefined) {
      handlers = new Set();
      this.handlers.set(topic, handlers);
    }
    const entry = handler as Handler;
    handlers.add(entry);
    return () => {
      handlers.delete(entry);
    };
  }
}
