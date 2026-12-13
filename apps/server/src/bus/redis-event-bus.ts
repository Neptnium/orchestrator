import { randomUUID } from 'node:crypto';
import type { OnModuleDestroy } from '@nestjs/common';
import { Redis } from 'ioredis';
import type { JsonLogger } from '../common/logger.js';
import { BUS_SIGNAL_SCHEMAS, type BusSignals, type BusTopic, type EventBus } from './event-bus.js';
import { InMemoryEventBus } from './in-memory-event-bus.js';

/** How long {@link RedisEventBus.start} waits for Redis before the server gives up starting. */
const START_TIMEOUT_MS = 30_000;

/** Tuning of a {@link RedisEventBus}, for tests. */
export interface RedisEventBusOptions {
  /** How long {@link RedisEventBus.start} waits for Redis (30 s by default). */
  startTimeoutMs?: number;
}
/** The longest wait between two reconnection attempts. */
const MAX_RECONNECT_DELAY_MS = 5_000;
/** A delivery failure is logged at most this often; the others are counted in the next line. */
const FAILURE_LOG_INTERVAL_MS = 10_000;
/** Largest message accepted from the channel: a signal is a few ids. */
const MAX_MESSAGE_CHARS = 4096;

/** A signal as it travels on the channel. */
interface Envelope {
  /** The server that published it, so that it ignores its own. */
  from: string;
  topic: BusTopic;
  message: unknown;
}

/**
 * {@link EventBus} for several servers: Redis publish/subscribe.
 *
 * @remarks
 * - **Signals only.** A message is a topic and a few ids, never data:
 *   receivers re-read Postgres. What arrives from Redis is checked against
 *   {@link BUS_SIGNAL_SCHEMAS} and dropped when it does not match.
 * - **Local first.** The handlers of this server run in-process, as with
 *   {@link InMemoryEventBus}, whether Redis is reachable or not; the other
 *   servers get the signal through one channel per installation
 *   (`orch.bus.<ORCH_INSTANCE_ID>`), and a server ignores its own.
 * - **Lost signals cost latency.** While Redis is unreachable, publishing
 *   drops the signal (nothing is queued in memory) and the subscriber
 *   resubscribes when it is back. The periodic re-reads (streams every 10 s,
 *   the command outbox every 2 s) cover what was lost.
 * - **Start.** {@link RedisEventBus.start} waits for both connections, so a
 *   server never starts without Redis; outages afterwards are tolerated.
 *   The URL is never logged.
 */
export class RedisEventBus implements EventBus, OnModuleDestroy {
  private readonly local: InMemoryEventBus;
  private readonly publisher: Redis;
  private readonly subscriber: Redis;
  private readonly origin = randomUUID();
  private readonly channel: string;
  private failures = 0;
  private lastFailureLogAt = 0;
  private closed = false;

  /**
   * Creates the bus; {@link RedisEventBus.start} connects it.
   *
   * @param url - `redis://` or `rediss://` URL, possibly with a password.
   * @param installation - `ORCH_INSTANCE_ID`: installations sharing a Redis never hear each other.
   * @param logger - Logger for delivery failures.
   * @param options - Tuning, for tests.
   */
  constructor(
    url: string,
    installation: string,
    private readonly logger: JsonLogger,
    private readonly options: RedisEventBusOptions = {},
  ) {
    this.local = new InMemoryEventBus(logger);
    this.channel = `orch.bus.${installation}`;
    const connection = {
      lazyConnect: true,
      connectTimeout: 10_000,
      retryStrategy: (attempt: number) => Math.min(attempt * 200, MAX_RECONNECT_DELAY_MS),
    };
    // Publishing while disconnected fails at once instead of queuing in memory.
    this.publisher = new Redis(url, { ...connection, enableOfflineQueue: false });
    this.subscriber = new Redis(url, { ...connection, autoResubscribe: true });
    for (const [role, client] of [
      ['publisher', this.publisher],
      ['subscriber', this.subscriber],
    ] as const) {
      // Without a listener, ioredis prints connection errors to the console.
      client.on('error', (error: Error) => {
        this.failed(`redis ${role} connection error`, error);
      });
    }
    this.subscriber.on('message', (channel: string, raw: string) => {
      if (channel === this.channel) this.receive(raw);
    });
  }

  /**
   * Connects to Redis and subscribes to the installation's channel.
   *
   * @returns When both connections are ready.
   * @throws Error when Redis cannot be reached within 30 seconds.
   */
  async start(): Promise<void> {
    const deadline = Date.now() + (this.options.startTimeoutMs ?? START_TIMEOUT_MS);
    await Promise.all([
      this.connect(this.publisher, deadline),
      this.connect(this.subscriber, deadline),
    ]);
    await this.subscriber.subscribe(this.channel);
  }

  /**
   * Publishes a signal: to this server's handlers at once, and to the other
   * servers through Redis. Never throws.
   *
   * @param topic - Signal name.
   * @param message - Signal payload.
   */
  publish<T extends BusTopic>(topic: T, message: BusSignals[T]): void {
    this.local.publish(topic, message);
    if (this.closed) return;
    const envelope: Envelope = { from: this.origin, topic, message };
    this.publisher.publish(this.channel, JSON.stringify(envelope)).catch((error: unknown) => {
      this.failed('redis publish failed', error);
    });
  }

  /**
   * Subscribes to a topic, for the signals of every server.
   *
   * @param topic - Signal name.
   * @param handler - Called for every signal.
   * @returns A function that removes the subscription.
   */
  subscribe<T extends BusTopic>(topic: T, handler: (message: BusSignals[T]) => void): () => void {
    return this.local.subscribe(topic, handler);
  }

  /** Closes both connections. */
  async onModuleDestroy(): Promise<void> {
    this.closed = true;
    await Promise.allSettled([this.publisher.quit(), this.subscriber.quit()]);
    this.publisher.disconnect();
    this.subscriber.disconnect();
  }

  /**
   * Connects one client and waits until it is ready. A failed attempt is
   * retried by the client itself (`retryStrategy`).
   *
   * @param client - The client.
   * @param deadline - Milliseconds since the epoch.
   * @throws Error once the deadline passed without a ready connection.
   */
  private async connect(client: Redis, deadline: number): Promise<void> {
    let lastError: unknown = null;
    const onError = (error: unknown): void => {
      lastError = error;
    };
    client.on('error', onError);
    try {
      const ready = new Promise<boolean>((resolve) => {
        const timer = setTimeout(
          () => {
            resolve(false);
          },
          Math.max(0, deadline - Date.now()),
        );
        client.once('ready', () => {
          clearTimeout(timer);
          resolve(true);
        });
      });
      client.connect().catch((error: unknown) => {
        lastError = error;
      });
      if (await ready) return;
      client.disconnect();
      const reason = lastError instanceof Error ? lastError.message : 'no answer';
      throw new Error(`Redis is not reachable (ORCH_REDIS_URL): ${reason}`, { cause: lastError });
    } finally {
      client.off('error', onError);
    }
  }

  /**
   * Hands a signal of another server to this server's handlers.
   *
   * @param raw - The message read from the channel.
   */
  private receive(raw: string): void {
    if (raw.length > MAX_MESSAGE_CHARS) return;
    let envelope: unknown;
    try {
      envelope = JSON.parse(raw);
    } catch {
      return;
    }
    if (typeof envelope !== 'object' || envelope === null) return;
    const { from, topic, message } = envelope as Partial<Envelope>;
    if (from === this.origin || typeof topic !== 'string') return;
    if (!Object.hasOwn(BUS_SIGNAL_SCHEMAS, topic)) return;
    const signal = parseSignal(topic, message);
    if (signal !== null) this.local.publish(topic, signal);
  }

  /**
   * Logs a delivery or connection failure, at most every ten seconds.
   *
   * @param what - What failed.
   * @param error - The error.
   */
  private failed(what: string, error: unknown): void {
    if (this.closed) return;
    this.failures += 1;
    const now = Date.now();
    if (now - this.lastFailureLogAt < FAILURE_LOG_INTERVAL_MS) return;
    this.lastFailureLogAt = now;
    this.logger.warn(what, {
      error: error instanceof Error ? error.message : String(error),
      failures: this.failures,
    });
    this.failures = 0;
  }
}

/**
 * Checks the payload of a signal received from another server.
 *
 * @param topic - Its topic.
 * @param message - Its unchecked payload.
 * @returns The payload with its known fields only, or null when it does not match.
 */
function parseSignal<T extends BusTopic>(topic: T, message: unknown): BusSignals[T] | null {
  const parsed = BUS_SIGNAL_SCHEMAS[topic].safeParse(message);
  return parsed.success ? parsed.data : null;
}
