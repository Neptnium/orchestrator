import { randomUUID } from 'node:crypto';
import { PassThrough } from 'node:stream';
import type { Notification } from '@app/protocol';
import type { Request, Response } from 'express';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { type AuthService, SESSION_COOKIE } from '../auth/auth.service.js';
import { InMemoryEventBus } from '../bus/in-memory-event-bus.js';
import { JsonLogger } from '../common/logger.js';
import { NotificationStream, notificationFrame } from './notification-stream.js';
import type { NotificationsService } from './notifications.service.js';

function setup() {
  const logger = new JsonLogger('error');
  const bus = new InMemoryEventBus(logger);
  const userId = randomUUID();
  const rows = Array.from({ length: 50 }, (): Notification => ({
    id: randomUUID(),
    type: 'ci_failed',
    title: 'CI failed on PR #23',
    description: 'A check failed.',
    context: 'Worker session',
    sessionId: randomUUID(),
    projectId: null,
    pullRequest: null,
    readAt: null,
    createdAt: '2026-01-01T00:00:00.000Z',
  }));
  const streamRows = vi.fn<NotificationsService['streamRows']>().mockResolvedValue(rows);
  const userForToken = vi.fn<AuthService['userForToken']>().mockResolvedValue({
    id: userId,
    email: 'reader@example.test',
  });
  const stream = new NotificationStream(
    bus,
    { streamRows } as unknown as NotificationsService,
    { userForToken } as unknown as AuthService,
    logger,
  );
  const response = Object.assign(new PassThrough({ highWaterMark: 1024 }), {
    status: vi.fn(),
    setHeader: vi.fn(),
    flushHeaders: vi.fn(),
  });
  const request = { cookies: { [SESSION_COOKIE]: 'test' } } as unknown as Request;
  return {
    bus,
    response,
    streamRows,
    userId,
    serve: () => stream.serve(request, response as unknown as Response, userId),
  };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

it('waits for drain before refreshing or sending the heartbeat', async () => {
  const { bus, response, streamRows, userId, serve } = setup();
  const started = serve();
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(response.writableNeedDrain).toBe(true);
    const queued = response.writableLength;
    bus.publish('notifications.changed', { userId });
    await vi.advanceTimersByTimeAsync(15_000);
    expect(response.writableLength).toBe(queued);
    expect(streamRows).toHaveBeenCalledTimes(1);
    response.resume();
    await started;
    expect(streamRows).toHaveBeenCalledTimes(2);
  } finally {
    response.destroy();
  }
});

it('destroys a blocked response at the drain deadline and clears its listeners and timers', async () => {
  const { bus, response, streamRows, userId, serve } = setup();
  const started = serve();
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(response.writableNeedDrain).toBe(true);
    await vi.advanceTimersByTimeAsync(30_000);
    await started;
    expect(response.destroyed).toBe(true);
    expect(response.listenerCount('drain')).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    bus.publish('notifications.changed', { userId });
    expect(streamRows).toHaveBeenCalledTimes(1);
  } finally {
    response.destroy();
  }
});

it('sends a frame when an unread notification only changes its text (a refusal count)', () => {
  const row: Notification = {
    id: randomUUID(),
    type: 'action_blocked',
    title: 'cleanup: action blocked',
    description: 'In Auto, the agent refused an action it judged dangerous.',
    context: null,
    projectId: null,
    sessionId: randomUUID(),
    pullRequest: null,
    readAt: null,
    createdAt: new Date().toISOString(),
  };
  const previous = new Map([[row.id, row]]);
  expect(notificationFrame(previous, [row])).toBeNull();
  const counted = {
    ...row,
    description: 'In Auto, the agent refused 3 actions it judged dangerous.',
  };
  expect(notificationFrame(previous, [counted])).toContain('refused 3 actions');
});
