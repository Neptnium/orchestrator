// The Redis EventBus against a real Redis: signals reach the other servers of
// the installation once, never another installation, and what arrives on the
// channel is checked. Two buses in this process stand for two servers.
import { setTimeout as sleep } from 'node:timers/promises';
import { Redis } from 'ioredis';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { BusSignals, BusTopic } from '../src/bus/event-bus.js';
import { RedisEventBus } from '../src/bus/redis-event-bus.js';
import { JsonLogger } from '../src/common/logger.js';
import { execIn, startRedis, type TestContainer } from './containers.js';
import { waitFor } from './harness.js';

let redis: TestContainer;
let url: string;
const buses: RedisEventBus[] = [];
const logger = new JsonLogger('error');

beforeAll(async () => {
  redis = await startRedis();
  url = `redis://127.0.0.1:${String(redis.port)}`;
});

afterEach(async () => {
  await Promise.all(buses.splice(0).map((bus) => bus.onModuleDestroy()));
});

afterAll(() => {
  redis.stop();
});

async function bus(installation = 'test'): Promise<RedisEventBus> {
  const created = new RedisEventBus(url, installation, logger);
  buses.push(created);
  await created.start();
  return created;
}

/** Records what a bus delivers for a topic. */
function record<T extends BusTopic>(on: RedisEventBus, topic: T): BusSignals[T][] {
  const seen: BusSignals[T][] = [];
  on.subscribe(topic, (message) => seen.push(message));
  return seen;
}

describe('RedisEventBus', () => {
  it('delivers a signal to the other servers once, and to its own handlers once', async () => {
    const a = await bus();
    const b = await bus();
    const onA = record(a, 'session.events');
    const onB = record(b, 'session.events');
    a.publish('session.events', { sessionId: 's-1' });
    await waitFor(() => (onB.length === 1 ? true : undefined), 'signal on the other server');
    await sleep(200);
    expect(onA).toEqual([{ sessionId: 's-1' }]);
    expect(onB).toEqual([{ sessionId: 's-1' }]);
  });

  it('carries every topic, null project scopes included', async () => {
    const a = await bus();
    const b = await bus();
    const scopes = record(b, 'project.changed');
    const runners = record(b, 'sandbox.runner');
    a.publish('project.changed', { projectId: null });
    a.publish('sandbox.runner', { sandboxId: 'x' });
    await waitFor(
      () => (scopes.length === 1 && runners.length === 1 ? true : undefined),
      'two signals',
    );
    expect(scopes).toEqual([{ projectId: null }]);
    expect(runners).toEqual([{ sandboxId: 'x' }]);
  });

  it('never delivers the signals of another installation', async () => {
    const a = await bus('one');
    const b = await bus('two');
    const onB = record(b, 'session.changed');
    const control = record(a, 'session.changed');
    a.publish('session.changed', { sessionId: 's' });
    await waitFor(() => (control.length === 1 ? true : undefined), 'local signal');
    await sleep(300);
    expect(onB).toEqual([]);
  });

  it('drops what does not match a signal, and keeps only the known fields', async () => {
    const b = await bus();
    const seen = record(b, 'sandbox.commands');
    const raw = new Redis(url);
    try {
      const channel = 'orch.bus.test';
      await raw.publish(channel, 'not json');
      await raw.publish(channel, JSON.stringify({ from: 'x', topic: 'nope', message: {} }));
      await raw.publish(channel, JSON.stringify({ from: 'x', topic: 'toString', message: {} }));
      await raw.publish(
        channel,
        JSON.stringify({ from: 'x', topic: 'sandbox.commands', message: { sandboxId: 42 } }),
      );
      await raw.publish(channel, JSON.stringify({ from: 'x', topic: 'sandbox.commands' }));
      await raw.publish(channel, JSON.stringify(['sandbox.commands']));
      await raw.publish(channel, 'x'.repeat(5000));
      await raw.publish(
        channel,
        JSON.stringify({
          from: 'x',
          topic: 'sandbox.commands',
          message: { sandboxId: 'ok', payload: 'data must never travel' },
        }),
      );
    } finally {
      raw.disconnect();
    }
    await waitFor(() => (seen.length === 1 ? true : undefined), 'the valid signal');
    await sleep(200);
    expect(seen).toEqual([{ sandboxId: 'ok' }]);
  });

  it('resubscribes after Redis drops its connection, and never throws while publishing', async () => {
    const a = await bus();
    const b = await bus();
    const seen = record(b, 'notifications.changed');
    execIn(redis, ['redis-cli', 'client', 'kill', 'type', 'pubsub']);
    execIn(redis, ['redis-cli', 'client', 'kill', 'type', 'normal']);
    // Published at once, and again until the other server has resubscribed:
    // what is lost while it reconnects costs latency only.
    expect(() => {
      a.publish('notifications.changed', { userId: 'u' });
    }).not.toThrow();
    await waitFor(
      () => {
        if (seen.length > 0) return true;
        a.publish('notifications.changed', { userId: 'u' });
        return undefined;
      },
      'signal after the reconnection',
      15_000,
    );
  });

  it('refuses to start without Redis', async () => {
    const unreachable = new RedisEventBus('redis://127.0.0.1:1', 'test', logger, {
      startTimeoutMs: 1500,
    });
    buses.push(unreachable);
    await expect(unreachable.start()).rejects.toThrow(/Redis is not reachable/);
  });
});
