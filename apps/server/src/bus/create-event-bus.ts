import type { JsonLogger } from '../common/logger.js';
import type { AppConfig } from '../config/config.js';
import type { EventBus } from './event-bus.js';
import { InMemoryEventBus } from './in-memory-event-bus.js';
import { RedisEventBus } from './redis-event-bus.js';

/**
 * Builds the event bus: Redis when `ORCH_REDIS_URL` is set (or the deprecated
 * `ORCH_EVENT_BUS` says so), in-process otherwise. Logs the warning of a
 * contradicting `ORCH_EVENT_BUS`.
 *
 * @remarks
 * The Redis bus is connected before it is returned, so a server never starts
 * without it (an async provider factory: Nest waits for it).
 *
 * @param config - Validated configuration.
 * @param logger - Logger of the bus.
 * @returns The connected bus.
 * @throws Error when Redis cannot be reached at start.
 */
export async function createEventBus(config: AppConfig, logger: JsonLogger): Promise<EventBus> {
  if (config.selectorWarnings.eventBus !== null) logger.warn(config.selectorWarnings.eventBus);
  if (config.eventBus.kind === 'memory') return new InMemoryEventBus(logger);
  const bus = new RedisEventBus(config.eventBus.url, config.instanceId, logger);
  await bus.start();
  return bus;
}
