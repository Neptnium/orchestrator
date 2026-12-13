import type { OrganizationAccess } from '../organizations/organization-access.js';
import type { ReviewsService } from '../reviews/reviews.service.js';
import { PassThrough } from 'node:stream';
import { SessionDetailSchema, type SessionEvent } from '@app/protocol';
import type { Request, Response } from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type AuthService, SESSION_COOKIE } from '../auth/auth.service.js';
import { InMemoryEventBus } from '../bus/in-memory-event-bus.js';
import { JsonLogger } from '../common/logger.js';
import type { EventLogService } from '../events/event-log.service.js';
import type { PullRequestsService } from '../pull-requests/pull-requests.service.js';
import { SessionStreamService } from './session-stream.service.js';
import type { SessionsService } from './sessions.service.js';

const sessionId = '01900000-0000-7000-8000-000000000001';
const timestamp = '2026-01-01T00:00:00.000Z';
const eventText = 'x'.repeat(8 * 1024);
const historySize = 1_200;

function fixture() {
  const logger = new JsonLogger('error');
  const bus = new InMemoryEventBus(logger);
  const listEvents = vi.fn((_id: string, after: number, limit: number) => {
    const events = Array.from(
      { length: Math.min(limit, Math.max(0, historySize - after)) },
      (_, index): SessionEvent => ({
        seq: after + index + 1,
        type: 'assistant.delta',
        payload: { turnId: 'turn', messageId: 'message', text: eventText },
        ts: timestamp,
      }),
    );
    const nextAfter = events.at(-1)?.seq ?? after;
    return Promise.resolve({ events, nextAfter, hasMore: nextAfter < historySize });
  });
  const detailById = vi.fn<SessionsService['detailById']>().mockResolvedValue(
    SessionDetailSchema.parse({
      id: sessionId,
      name: 'Replay fixture',
      status: 'ready',
      driver: 'fake',
      repoUrl: null,
      sandboxId: null,
      lastSeq: historySize,
      createdAt: timestamp,
      updatedAt: timestamp,
      sandbox: null,
    }),
  );
  const service = new SessionStreamService(
    bus,
    { listEvents } as unknown as EventLogService,
    { detailById } as unknown as SessionsService,
    {
      userForToken: () => Promise.resolve({ id: sessionId, email: 'reader@example.test' }),
    } as unknown as AuthService,
    {
      checkSession: () => Promise.resolve({ project_id: null, organization_id: null }),
    } as unknown as OrganizationAccess,
    logger,
    { read: () => Promise.resolve(null) } as unknown as ReviewsService,
    { configured: false, detail: () => Promise.resolve(null) } as unknown as PullRequestsService,
  );
  // Use Node's real writable queue and drain semantics with a reader that can be paused.
  const response = Object.assign(new PassThrough({ highWaterMark: 4 * 1024 }), {
    status: vi.fn(),
    setHeader: vi.fn(),
    flushHeaders: vi.fn(),
  });
  const request = { cookies: { [SESSION_COOKIE]: 'test' } } as unknown as Request;
  const serve = () =>
    service.serve(request, response as unknown as Response, sessionId, 0, { id: sessionId });
  return { bus, listEvents, detailById, response, serve };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('F18: SSE replay backpressure', () => {
  it('bounds queued bytes and Postgres reads while the reader is paused, then replays in order', async () => {
    const { bus, listEvents, detailById, response, serve } = fixture();
    const replay = serve();
    try {
      // Over 9 MiB of history, with both a live signal and a heartbeat while paused.
      await vi.advanceTimersByTimeAsync(0);
      expect(response.writableNeedDrain).toBe(true);
      expect(response.writableLength).toBeLessThan(16 * 1024);
      expect(listEvents).toHaveBeenCalledTimes(1);
      const blockedBytes = response.writableLength;
      bus.publish('session.events', { sessionId });
      bus.publish('session.changed', { sessionId });
      await vi.advanceTimersByTimeAsync(15_000);
      expect(response.writableLength).toBe(blockedBytes);
      expect(listEvents).toHaveBeenCalledTimes(1);
      expect(detailById).toHaveBeenCalledTimes(1);

      const ids: number[] = [];
      response.on('data', (chunk: Buffer) => {
        const id = /^id: (\d+)/.exec(chunk.toString())?.[1];
        if (id !== undefined) ids.push(Number(id));
      });
      await replay;
      expect(listEvents.mock.calls.length).toBeGreaterThan(1);
      expect(ids).toEqual(Array.from({ length: historySize }, (_, index) => index + 1));
      expect(detailById).toHaveBeenCalledTimes(2);
    } finally {
      response.destroy();
    }
  });

  it.each(['timeout', 'close', 'error'])('releases a blocked replay on %s', async (cause) => {
    const { bus, listEvents, response, serve } = fixture();
    const replay = serve();
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(response.writableNeedDrain).toBe(true);
      if (cause === 'timeout') await vi.advanceTimersByTimeAsync(30_000);
      else if (cause === 'close') response.destroy();
      else response.emit('error', new Error('test response failure'));
      await vi.advanceTimersByTimeAsync(0);
      await replay;
      expect(response.destroyed).toBe(true);
      expect(response.listenerCount('drain')).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
      bus.publish('session.events', { sessionId });
      await vi.advanceTimersByTimeAsync(0);
      expect(listEvents).toHaveBeenCalledTimes(1);
    } finally {
      response.destroy();
    }
  });

  it('closes the response and clears timers when the initial status read fails', async () => {
    const { detailById, response, serve } = fixture();
    detailById.mockRejectedValueOnce(new Error('test status read failure'));
    try {
      await expect(serve()).resolves.toBeUndefined();
      expect(response.destroyed).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      response.destroy();
    }
  });
});
