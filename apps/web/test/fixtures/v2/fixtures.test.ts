import {
  ApiErrorSchema,
  CommandAcceptedSchema,
  DriverInfoSchema,
  EventsPageSchema,
  MeSchema,
  SessionDetailSchema,
  SessionEventSchema,
  SessionSummarySchema,
  nextSessionStatus,
  type SessionStatus,
} from '@app/protocol';
import { describe, expect, it } from 'vitest';
import {
  FIXTURE_NOW,
  account,
  drivers,
  mockApiResponse,
  project,
  sessionDetail,
  sessionEvents,
  sessionStreams,
  workerBySlug,
  workers,
  type MockResponse,
} from './index';

/**
 * Calls the mock API.
 *
 * @param method - HTTP method.
 * @param url - Path and query.
 * @param authenticated - Whether the user is logged in.
 * @returns The answer.
 */
function call(method: string, url: string, authenticated = true): MockResponse {
  const parsed = new URL(url, 'http://localhost');
  return mockApiResponse(
    { method, pathname: parsed.pathname, searchParams: parsed.searchParams },
    { authenticated },
  );
}

/**
 * Decodes a JSON answer.
 *
 * @param response - The answer.
 * @returns The body.
 */
function body(response: MockResponse): unknown {
  return JSON.parse(response.body);
}

describe('V2 fixtures', () => {
  it('have the sample account of SPEC.md', () => {
    expect(MeSchema.parse(account)).toEqual(account);
    expect(account.email).toBe('you@example.com');
  });

  it('have the worker sessions of SPEC.md, in table order', () => {
    expect(workers.map((w) => [w.branch, w.pr, w.state])).toEqual([
      ['elf-run', null, 'Working'],
      ['star-trails', 96, 'Awaiting review'],
      ['christmas-bauble', 94, 'Approved'],
      ['cropped-stego', null, 'Working'],
      ['speed-trap', 95, 'Checks running'],
      ['iot-mqtt-chal', 90, 'Fixing CI failures'],
      ['santa-badge-cpa', null, 'Working'],
      ['uart-capture', null, 'Needs your input'],
      ['challenge-ideas', 87, 'Awaiting review'],
      [null, null, 'Idle'],
    ]);
    expect(new Set(workers.map((w) => w.summary.id)).size).toBe(workers.length);
    expect(project.name).toBe('cctf-2');
  });

  it.each(workers.map((w) => [w.slug, w] as const))(
    '%s: summary, detail and events match the protocol schemas',
    (_slug, fixture) => {
      expect(SessionSummarySchema.parse(fixture.summary)).toEqual(fixture.summary);
      const detail = sessionDetail(fixture);
      expect(SessionDetailSchema.parse(detail)).toEqual(detail);

      const events = sessionEvents(fixture);
      // Parsing applies payload defaults: equality proves the fixtures already carry them.
      for (const event of events) expect(SessionEventSchema.parse(event)).toEqual(event);
      expect(events.map((event) => event.seq)).toEqual(events.map((_, index) => index + 1));
      expect(events.at(-1)?.seq).toBe(fixture.summary.lastSeq);
      expect(events[0]?.type).toBe('session.created');

      // The stored status is the projection of the log, as the server computes it.
      const projected = events.reduce<SessionStatus>(
        (status, event) => nextSessionStatus(status, event.type),
        'provisioning',
      );
      expect(projected).toBe(fixture.summary.status);
      expect(Date.parse(fixture.summary.updatedAt)).toBeLessThanOrEqual(Date.parse(FIXTURE_NOW));
    },
  );

  it('never contain a real address or home folder', () => {
    const text = JSON.stringify({ account, project, workers, streams: sessionStreams() });
    const emails = text.match(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g) ?? [];
    expect(new Set(emails)).toEqual(new Set(['you@example.com']));
    expect(text).not.toMatch(/\/Users\/|\/home\/|C:\\\\/);
    expect(text).toContain('~/code/cctf-2');
  });
});

describe('mock API', () => {
  it('answers the session routes with protocol-valid bodies', () => {
    const me = call('GET', '/api/auth/me');
    expect(me.status).toBe(200);
    expect(MeSchema.parse(body(me))).toEqual(account);

    const list = call('GET', '/api/sessions');
    expect(SessionSummarySchema.array().parse(body(list))).toHaveLength(workers.length);

    const drivers200 = call('GET', '/api/drivers');
    expect(DriverInfoSchema.array().parse(body(drivers200))).toEqual(drivers);

    const elf = workerBySlug('elf-run');
    const detail = call('GET', `/api/sessions/${elf.summary.id}`);
    expect(SessionDetailSchema.parse(body(detail)).name).toBe(elf.title);
  });

  it('pages events after a seq', () => {
    const elf = workerBySlug('elf-run');
    const page = EventsPageSchema.parse(
      body(call('GET', `/api/sessions/${elf.summary.id}/events?after=4&limit=3`)),
    );
    expect(page.events.map((event) => event.seq)).toEqual([5, 6, 7]);
    expect(page.nextAfter).toBe(7);
    expect(page.hasMore).toBe(true);
    const rest = EventsPageSchema.parse(
      body(call('GET', `/api/sessions/${elf.summary.id}/events?after=7`)),
    );
    expect(rest.events.map((event) => event.seq)).toEqual([8, 9, 10]);
    expect(rest.hasMore).toBe(false);
  });

  it('accepts commands without changing anything', () => {
    const id = workerBySlug('toy-debug-port').summary.id;
    const prompt = call('POST', `/api/sessions/${id}/prompts`);
    expect(prompt.status).toBe(202);
    CommandAcceptedSchema.parse(body(prompt));
    CommandAcceptedSchema.parse(body(call('POST', `/api/sessions/${id}/permissions/perm-1`)));
    expect(call('GET', `/api/sessions/${id}`).body).toBe(
      JSON.stringify(sessionDetail(workerBySlug('toy-debug-port'))),
    );
  });

  it('answers 401 when logged out, except for login', () => {
    const me = call('GET', '/api/auth/me', false);
    expect(me.status).toBe(401);
    ApiErrorSchema.parse(body(me));
    expect(call('POST', '/api/auth/login', false).status).toBe(200);
    expect(call('POST', '/api/auth/logout', false).status).toBe(204);
  });

  it('answers 404 with an API error for unknown sessions and routes', () => {
    const unknown = call('GET', '/api/sessions/00000000-0000-4000-8000-000000000000');
    expect(unknown.status).toBe(404);
    expect(ApiErrorSchema.parse(body(unknown)).message).toBe('Session not found');
    expect(call('GET', '/api/nope').status).toBe(404);
    expect(call('DELETE', `/api/sessions/${workers[0]!.summary.id}/stream`).status).toBe(404);
  });

  it('streams a status snapshot and the events of every session', () => {
    const streams = sessionStreams();
    expect(Object.keys(streams)).toHaveLength(workers.length);
    for (const fixture of workers) {
      const stream = streams[fixture.summary.id]!;
      SessionDetailSchema.parse(stream.status);
      expect(stream.events).toEqual(sessionEvents(fixture));
    }
  });
});
