import {
  APP_DISPLAY_NAME,
  AGENT_DRIVER_LABELS,
  ApiErrorSchema,
  AttachmentRefSchema,
  BOARD_STATE_INFO,
  BoardSchema,
  CommandAcceptedSchema,
  DriverInfoSchema,
  EventsPageSchema,
  MeSchema,
  NO_PROJECT,
  ProjectListSchema,
  ProjectSchema,
  ProjectSnapshotSchema,
  SessionDetailSchema,
  SessionEventSchema,
  SessionSummarySchema,
  buildBoard,
  deriveBoardPlacement,
  foldSessionActivity,
  queuedPrompts,
  sessionDisplayTitle,
  sessionSlug,
  workerBranchName,
  type BoardTone,
} from '@app/protocol';
import { latestModelReport } from '../../../src/features/session/composer/catalog';
import { foldSettings, settingsOfSession } from '../../../src/features/session/composer/settings';
import type { StatusTone } from '../../../src/ui/tone';
import { describe, expect, it } from 'vitest';
import {
  CREATED_PROJECT_ID,
  CREATED_SESSION_ID,
  FIXTURE_NOW,
  account,
  composerSessionBySlug,
  composerSessions,
  fixtureId,
  queuedAttachment,
  uploadedAttachment,
  archivedWorkers,
  board,
  boardProjectStreams,
  drivers,
  mockApiResponse,
  project,
  projectRecord,
  projectSnapshot,
  projectStreams,
  sessionDetail,
  sessionEvents,
  sessionStreams,
  workerBySlug,
  workers,
  type MockResponse,
} from './index';

/** The design's hue for each protocol tone (SPEC.md "Status colours"). */
const TONE_HUES: Record<BoardTone, StatusTone> = {
  progress: 'blue',
  fixing: 'pink',
  attention: 'orange',
  success: 'green',
  danger: 'red',
  neutral: 'idle',
};

/**
 * Calls the mock API.
 *
 * @param method - HTTP method.
 * @param url - Path and query.
 * @param authenticated - Whether the user is logged in.
 * @returns The answer.
 */
function call(
  method: string,
  url: string,
  authenticated = true,
  requestBody?: unknown,
): MockResponse {
  const parsed = new URL(url, 'http://localhost');
  return mockApiResponse(
    { method, pathname: parsed.pathname, searchParams: parsed.searchParams, body: requestBody },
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
  });

  it('have the cctf-2 board of the board preview', () => {
    expect(BoardSchema.parse(board)).toEqual(board);
    expect(board.projectId).toBe(project.id);
    expect(board.columns.map((column) => [column.stage, column.cards.length])).toEqual([
      ['building', 4],
      ['validating', 1],
      ['in_review', 3],
      ['ready', 1],
    ]);
  });

  it('have the cctf-2 project, valid for the protocol', () => {
    expect(ProjectSchema.parse(projectRecord())).toEqual(projectRecord());
    expect(project).toMatchObject({ name: 'cctf-2', branchPrefix: 'ao', path: '~/code/cctf-2' });
  });

  it.each(workers.map((w) => [w.slug, w] as const))(
    '%s: SPEC table matches the protocol (title, branch, board column and state)',
    (_slug, fixture) => {
      const { summary } = fixture;
      expect(sessionDisplayTitle(summary)).toBe(fixture.title);
      expect(summary.branch).toBe(
        fixture.branch === null
          ? null
          : workerBranchName(project.branchPrefix, sessionSlug(summary.name)),
      );
      expect(summary.pullRequest?.number ?? null).toBe(fixture.pr);

      const board = buildBoard(
        project.id,
        workers.map((w) => w.summary),
      );
      const card = board.columns
        .flatMap((column) => column.cards.map((c) => ({ ...c, stage: column.stage })))
        .find((c) => c.sessionId === summary.id);
      expect(card?.stage ?? null).toBe(fixture.stage);
      if (card === undefined) return;
      const placement = deriveBoardPlacement({
        role: summary.role,
        archived: summary.archivedAt !== null,
        activity: summary.activity,
        pullRequest: summary.pullRequest,
      });
      expect(placement?.stage).toBe(fixture.stage);
      const info = BOARD_STATE_INFO[card.state];
      expect(info.label).toBe(fixture.state);
      expect(TONE_HUES[info.tone]).toBe(fixture.tone);
    },
  );

  it('have one archived cctf-2 session, off the board', () => {
    expect(archivedWorkers.map((w) => [w.branch, w.state])).toEqual([['gift-wrap', 'Idle']]);
    const [archived] = archivedWorkers;
    expect(archived?.summary).toMatchObject({ projectId: project.id, activity: 'idle' });
    expect(archived?.summary.archivedAt).not.toBeNull();
    expect(workers.every((w) => w.summary.archivedAt === null)).toBe(true);
    const ids = board.columns.flatMap((column) => column.cards.map((card) => card.sessionId));
    expect(ids).not.toContain(archived?.summary.id);
  });

  it('have the snapshots of the cctf-2 and project-less streams', () => {
    const streams = projectStreams();
    expect(Object.keys(streams).sort()).toEqual(
      [project.id, NO_PROJECT, ...Object.keys(boardProjectStreams())].sort(),
    );
    const cctf = ProjectSnapshotSchema.parse(streams[project.id]);
    expect(cctf).toEqual(streams[project.id]);
    expect(cctf.project).toEqual(projectRecord());
    expect(cctf.sessions).toHaveLength(workers.length - 1);
    expect(cctf.archivedSessionCount).toBe(1);
    // Newest first, as the server sends them.
    const created = cctf.sessions.map((session) => Date.parse(session.createdAt));
    expect(created).toEqual([...created].sort((a, b) => b - a));
    expect(buildBoard(project.id, cctf.sessions)).toEqual(board);
    const none = ProjectSnapshotSchema.parse(streams[NO_PROJECT]);
    expect(none.project).toBeNull();
    expect(none.sessions.map((session) => session.name)).toEqual(['Liste des challenges']);
    expect(none.archivedSessionCount).toBe(0);
    expect(projectSnapshot('00000005-0000-4000-8000-0000000000ff')).toBeUndefined();
  });

  it.each([...workers, ...archivedWorkers].map((w) => [w.slug, w] as const))(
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

      // Status and activity are the projection of the log, as the server stores them.
      expect(foldSessionActivity(events)).toEqual({
        status: fixture.summary.status,
        activity: fixture.summary.activity,
      });
      expect(Date.parse(fixture.summary.updatedAt)).toBeLessThanOrEqual(Date.parse(FIXTURE_NOW));
    },
  );

  it('never contain a real address or home folder', () => {
    const text = JSON.stringify({
      account,
      project,
      workers,
      archivedWorkers,
      streams: sessionStreams(),
      projectStreams: projectStreams(),
    });
    const emails = text.match(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g) ?? [];
    expect(new Set(emails)).toEqual(new Set(['you@example.com']));
    expect(text).not.toMatch(/\/Users\/|\/home\/|C:\\\\/);
    expect(text).toContain('~/code/cctf-2');
    expect(text).not.toContain(APP_DISPLAY_NAME);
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
    for (const driver of drivers) {
      expect(driver.models.filter((model) => model.isDefault)).toHaveLength(1);
    }
    expect(drivers.find((d) => d.id === 'claude-code')?.models.map((m) => m.label)).toEqual([
      'Fable 5.2',
      'Opus 5.5',
      'Opus 5.5 (1M context)',
      'Sonnet 5.5',
    ]);
    expect(AGENT_DRIVER_LABELS['claude-code']).toBe('Claude Code');

    const elf = workerBySlug('elf-run');
    const detail = call('GET', `/api/sessions/${elf.summary.id}`);
    expect(sessionDisplayTitle(SessionDetailSchema.parse(body(detail)))).toBe(elf.title);
  });

  it('answers the project routes and scopes the session list', () => {
    expect(ProjectListSchema.parse(body(call('GET', '/api/projects')))).toEqual([projectRecord()]);
    expect(ProjectSchema.parse(body(call('GET', `/api/projects/${project.id}`))).name).toBe(
      'cctf-2',
    );
    const scoped = SessionSummarySchema.array().parse(
      body(call('GET', `/api/sessions?projectId=${project.id}`)),
    );
    expect(scoped).toHaveLength(workers.length - 1);
    const none = SessionSummarySchema.array().parse(
      body(call('GET', '/api/sessions?projectId=none')),
    );
    expect(none.map((summary) => summary.name)).toEqual(['Liste des challenges']);
    const archived = SessionSummarySchema.array().parse(
      body(call('GET', '/api/sessions?archived=true')),
    );
    expect(archived).toEqual(archivedWorkers.map((fixture) => fixture.summary));
    expect(body(call('GET', '/api/sessions?projectId=none&archived=true'))).toEqual([]);
    expect(BoardSchema.parse(body(call('GET', `/api/projects/${project.id}/board`)))).toEqual(
      board,
    );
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

  it('creates a session from the request body', () => {
    const created = call('POST', '/api/sessions', true, {
      name: ' Nouveau challenge ',
      repoUrl: null,
      driver: 'codex',
    });
    expect(created.status).toBe(201);
    expect(SessionDetailSchema.parse(body(created))).toMatchObject({
      id: CREATED_SESSION_ID,
      name: 'Nouveau challenge',
      driver: 'codex',
      status: 'provisioning',
      repoUrl: null,
    });
  });

  it('creates a worker in the cctf-2 project with its branch', () => {
    const created = SessionDetailSchema.parse(
      body(
        call('POST', '/api/sessions', true, {
          name: 'snow-globe',
          title: 'Forensics easy : boule à neige (snow-globe)',
          projectId: project.id,
          role: 'worker',
          driver: 'claude-code',
        }),
      ),
    );
    expect(created).toMatchObject({
      projectId: project.id,
      role: 'worker',
      title: 'Forensics easy : boule à neige (snow-globe)',
      branch: 'ao/snow-globe/root',
      repoUrl: project.repoUrl,
    });
  });

  it('creates a project with the server defaults', () => {
    const created = call('POST', '/api/projects', true, {
      name: 'cctf-3',
      repoUrl: 'https://git.example.com/you/cctf-3.git',
    });
    expect(created.status).toBe(201);
    expect(ProjectSchema.parse(body(created))).toMatchObject({
      id: CREATED_PROJECT_ID,
      name: 'cctf-3',
      defaultBranch: 'main',
      branchPrefix: 'orch',
      initial: 'c',
    });
  });

  it('updates pin, archive and title of a session, and archives the project', () => {
    const id = workerBySlug('elf-run').summary.id;
    const pinned = SessionDetailSchema.parse(
      body(call('PATCH', `/api/sessions/${id}`, true, { pinned: true })),
    );
    expect(pinned.pinnedAt).toBe(FIXTURE_NOW);
    expect(pinned.archivedAt).toBeNull();
    const archived = SessionDetailSchema.parse(
      body(call('PATCH', `/api/sessions/${id}`, true, { archived: true, title: null })),
    );
    expect(archived).toMatchObject({ archivedAt: FIXTURE_NOW, title: null });
    const restored = SessionDetailSchema.parse(
      body(
        call('PATCH', `/api/sessions/${workerBySlug('gift-wrap').summary.id}`, true, {
          archived: false,
        }),
      ),
    );
    expect(restored.archivedAt).toBeNull();
    const project200 = ProjectSchema.parse(
      body(call('PATCH', `/api/projects/${project.id}`, true, { archived: true })),
    );
    expect(project200.archivedAt).toBe(FIXTURE_NOW);
  });

  it('deletes only sessions that have ended, like the server', () => {
    const running = call('DELETE', `/api/sessions/${workerBySlug('elf-run').summary.id}`);
    expect(running.status).toBe(409);
    ApiErrorSchema.parse(body(running));
    const stopping = call('POST', `/api/sessions/${workerBySlug('elf-run').summary.id}/stop`);
    expect(SessionDetailSchema.parse(body(stopping)).status).toBe('stopping');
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
    expect(Object.keys(streams)).toHaveLength(
      workers.length + archivedWorkers.length + composerSessions.length,
    );
    for (const fixture of [...workers, ...archivedWorkers]) {
      const stream = streams[fixture.summary.id]!;
      SessionDetailSchema.parse(stream.status);
      expect(stream.events).toEqual(sessionEvents(fixture));
    }
  });
});

describe('composer fixtures', () => {
  it('queue two prompts behind a running turn, the second with a file', () => {
    const { detail, events } = composerSessionBySlug('composer-queued');
    expect(detail.status).toBe('running');
    const queue = queuedPrompts(events);
    expect(queue.map((prompt) => prompt.text)).toEqual([
      'Ajoute aussi un indice sur la latitude dans le README.',
      expect.stringContaining('Puis vérifie la trace GPX jointe'),
    ]);
    expect(queue[1]?.attachments).toEqual([queuedAttachment]);
    AttachmentRefSchema.parse(queuedAttachment);
  });

  it('carry the settings, the reported models and an automatic decision in their events', () => {
    const queued = composerSessionBySlug('composer-queued');
    expect(foldSettings(queued.events, settingsOfSession(undefined))).toEqual({
      model: 'opus-5.5',
      effort: 'xhigh',
      approvalMode: 'auto',
    });
    expect(settingsOfSession(queued.detail)).toEqual({
      model: 'opus-5.5',
      effort: 'xhigh',
      approvalMode: 'auto',
    });
    expect(latestModelReport(queued.events, 'claude-code')?.models.map((m) => m.label)).toEqual([
      'Fable 5.2',
      'Opus 5.5',
      'Opus 5.5 (1M context)',
      'Sonnet 5.5',
    ]);
    const automatic = queued.events.find(
      (event) => event.type === 'permission.resolved' && event.payload.source === 'approval_mode',
    );
    expect(automatic).toBeDefined();

    const codex = composerSessionBySlug('composer-codex');
    expect(codex.detail).toMatchObject({ driver: 'codex', status: 'ready', model: 'gpt-6.2-sol' });
    expect(foldSettings(codex.events, settingsOfSession(undefined))).toEqual({
      model: 'gpt-6.2-sol',
      effort: 'low',
      approvalMode: 'auto',
    });
  });

  it('are served by the mock API but not listed with the workers', () => {
    for (const fixture of composerSessions) {
      const detail = call('GET', `/api/sessions/${fixture.detail.id}`);
      expect(SessionDetailSchema.parse(body(detail))).toEqual(fixture.detail);
      SessionEventSchema.array().parse(fixture.events);
    }
    const listed = SessionSummarySchema.array().parse(body(call('GET', '/api/sessions')));
    expect(listed).toHaveLength(workers.length);
  });

  it('answer the composer routes like the server', () => {
    const { detail, events } = composerSessionBySlug('composer-queued');
    const config = call('POST', `/api/sessions/${detail.id}/config`, true, { effort: 'low' });
    expect(config.status).toBe(202);
    CommandAcceptedSchema.parse(body(config));

    const queued = queuedPrompts(events)[0]!.commandId;
    const cancelled = call('DELETE', `/api/sessions/${detail.id}/prompts/${queued}`);
    expect(cancelled.status).toBe(202);
    CommandAcceptedSchema.parse(body(cancelled));
    // The first prompt's turn has started.
    const tooLate = call('DELETE', `/api/sessions/${detail.id}/prompts/${fixtureId(4, 2011)}`);
    expect(tooLate.status).toBe(409);
    ApiErrorSchema.parse(body(tooLate));

    const upload = call('POST', '/api/attachments');
    expect(upload.status).toBe(201);
    expect(AttachmentRefSchema.parse(body(upload))).toEqual(uploadedAttachment);
  });
});
