import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { NotificationListSchema, type NotificationCounts, type SessionDetail } from '@app/protocol';
import { expect, it } from 'vitest';
import { hashPassword } from '../src/auth/password.js';
import { DATABASE, type Db } from '../src/db/database.js';
import { NotificationsService } from '../src/notifications/notifications.service.js';
import {
  ApiClient,
  createTestDatabase,
  startTestServer,
  StubSandboxProvider,
  testConfig,
  waitFor,
} from './harness.js';

const inbox = '/api/notifications';

it('groups notifications across pages and propagates personal bulk triage to another tab', async () => {
  const database = await createTestDatabase();
  const config = testConfig(database.url);
  try {
    const server = await startTestServer(config, new StubSandboxProvider());
    try {
      const owner = new ApiClient(server.url);
      expect((await owner.login()).status).toBe(200);
      const db = server.app.get<Db>(DATABASE);
      const otherId = randomUUID();
      const email = 'inbox-other@example.test';
      const password = randomUUID();
      await db
        .insertInto('users')
        .values({
          id: otherId,
          email,
          password_hash: await hashPassword(password),
        })
        .execute();
      const other = new ApiClient(server.url);
      expect((await other.login(email, password)).status).toBe(200);
      const session = await owner.json<SessionDetail>('POST', '/api/sessions', { name: 'Worker' });
      const second = await owner.json<SessionDetail>('POST', '/api/sessions', {
        name: 'Other worker',
      });
      const notices = server.app.get(NotificationsService);

      const completion = { sessionId: session.id, subject: { type: 'worker_finished' } } as const;
      const firstId = randomUUID();
      const latestId = randomUUID();
      const projectReport = (id: string, seq: number) =>
        db.transaction().execute(async (tx) => {
          const worker = await tx
            .selectFrom('sessions')
            .selectAll()
            .where('id', '=', session.id)
            .forUpdate()
            .executeTakeFirstOrThrow();
          return notices.projectSessionEvent(
            tx,
            worker,
            {
              type: 'worker.report',
              ts: new Date().toISOString(),
              seq,
              payload: { state: 'done', id },
            },
            worker,
          );
        });
      expect(await projectReport(firstId, 1)).toBe(true);
      expect(await projectReport(latestId, 2)).toBe(true);
      expect(await projectReport(firstId, 3)).toBe(false);
      expect(await projectReport(latestId, 4)).toBe(false);
      const permission = await notices.raise({
        sessionId: session.id,
        subject: { type: 'needs_input' },
        dedupeKey: 'permission-1',
      });
      const external = await notices.raise({
        ...completion,
        recipientId: otherId,
        dedupeKey: latestId,
      });
      const separate = await notices.raise({
        ...completion,
        sessionId: second.id,
        dedupeKey: 'report-3',
      });
      expect([permission, external, separate]).not.toContain(null);

      const page = NotificationListSchema.parse(
        await owner.json('GET', inbox + '?limit=1&groupCounts=true'),
      );
      expect(page).toMatchObject({
        notifications: [separate],
        unreadCount: 3,
        total: 3,
        hasMore: true,
        groupCounts: {
          [session.id]: { unreadCount: 2, total: 2 },
          [second.id]: { unreadCount: 1, total: 1 },
        },
      });

      const controller = new AbortController();
      try {
        const response = await fetch(server.url + inbox + '/stream', {
          headers: { cookie: owner.cookieHeader },
          signal: controller.signal,
        });
        expect(response.status).toBe(200);
        const frames: unknown[] = [];
        const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
        const consume = (async () => {
          let pending = '';
          for (;;) {
            const { value, done } = await reader.read();
            if (done) return;
            pending += value;
            const blocks = pending.split('\n\n');
            pending = blocks.pop() ?? '';
            for (const block of blocks) {
              const data = block.split('\n').find((line) => line.startsWith('data: '));
              if (data !== undefined) frames.push(JSON.parse(data.slice(6)));
            }
          }
        })().catch((error: unknown) => {
          if (!controller.signal.aborted) throw error;
        });
        try {
          await waitFor(() => frames[0], 'initial inbox snapshot');
          const mark = (body: { sessionId: string } | { all: true }) =>
            owner.json<NotificationCounts>('POST', inbox + '/read', body);
          expect(await mark({ sessionId: session.id })).toEqual({ total: 3, unreadCount: 1 });
          const read = NotificationListSchema.parse(
            await waitFor(() => frames[1], 'session read snapshot'),
          );
          expect(read.unreadCount).toBe(1);
          expect(read.notifications[0]).toEqual(separate);
          const readRows = read.notifications.filter((row) => row.sessionId === session.id);
          expect(readRows).toHaveLength(2);
          expect(readRows.every((row) => row.readAt !== null)).toBe(true);
          expect(await mark({ all: true })).toEqual({ total: 3, unreadCount: 0 });
          expect(await waitFor(() => frames[2], 'mark all frame')).toMatchObject({
            unreadCount: 0,
          });
          expect((await owner.request('DELETE', `${inbox}/groups/${session.id}`)).status).toBe(204);
          expect(await waitFor(() => frames[3], 'clear group snapshot')).toMatchObject({
            total: 1,
            unreadCount: 0,
            notifications: [{ id: separate?.id }],
          });
          expect(await notices.raise({ ...completion, dedupeKey: latestId })).toBeNull();
          expect(await other.json('GET', inbox)).toMatchObject({
            notifications: [external],
            total: 1,
            unreadCount: 1,
          });
        } finally {
          controller.abort();
          await consume;
        }
      } finally {
        controller.abort();
      }
    } finally {
      await server.close();
    }
  } finally {
    await rm(config.blob.dir, { recursive: true, force: true });
    await database.drop();
  }
});
