// @vitest-environment jsdom
import { NO_PROJECT, SessionSummarySchema, type ProjectScope } from '@app/protocol';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from '../../../test/dom';
import {
  FIXTURE_NOW,
  board,
  fixtureTime,
  project,
  projectSnapshot,
  workerBySlug,
} from '../../../test/fixtures/v2';
import { authKeys } from '../auth/queries';
import { reconnectDelay, DEFAULT_PROJECT_STREAM_BACKOFF } from './project-stream-hub';
import { projectKeys } from './queries';
import { projectStreamHub, useProjectBoard, useProjectStream } from './use-project-stream';

/** An `EventSource` the test drives by hand. */
class ControlledSource extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 2;
  static opened: ControlledSource[] = [];
  readyState = ControlledSource.CONNECTING;

  constructor(readonly url: string) {
    super();
    ControlledSource.opened.push(this);
  }

  frame(event: string, data: unknown): void {
    act(() => {
      this.dispatchEvent(new MessageEvent(event, { data: JSON.stringify(data) }));
    });
  }

  snapshot(scope: ProjectScope = project.id): void {
    this.readyState = ControlledSource.OPEN;
    this.frame('snapshot', projectSnapshot(scope));
  }

  fail(): void {
    act(() => {
      this.dispatchEvent(new Event('error'));
    });
  }

  close(): void {
    this.readyState = ControlledSource.CLOSED;
  }
}

/** Streams opened so far for a scope. */
function openedFor(scope: ProjectScope): ControlledSource[] {
  return ControlledSource.opened.filter((source) => source.url === `/api/projects/${scope}/stream`);
}

/** The last stream opened. */
function last(): ControlledSource {
  const source = ControlledSource.opened.at(-1);
  if (source === undefined) throw new Error('No stream opened');
  return source;
}

/** Renders the stream state of a scope as data attributes. */
function Probe({ scope, name }: { scope: ProjectScope | null; name: string }) {
  const state = useProjectStream(scope);
  return (
    <p
      data-name={name}
      data-connection={state?.connection ?? 'none'}
      data-failures={state?.failures ?? -1}
      data-ids={state?.data?.sessions.map((session) => session.id).join(',') ?? ''}
      data-archived={state?.data?.archivedSessionCount ?? -1}
      data-project={state?.data?.project?.name ?? ''}
    />
  );
}

/** Renders the board built from the stream. */
function BoardProbe() {
  const { board: built, sessions } = useProjectBoard(project.id);
  return (
    <p
      data-name="board"
      data-cards={built?.columns.map((column) => column.cards.length).join(',') ?? ''}
      data-sessions={sessions.length}
    />
  );
}

/** A probe's element. */
function probe(name: string): HTMLElement {
  const element = document.querySelector<HTMLElement>(`[data-name="${name}"]`);
  if (element === null) throw new Error(`No probe ${name}`);
  return element;
}

/** Advances fake time inside act. */
function advance(ms: number): void {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
}

let client: QueryClient;

/**
 * Renders probes inside a query client whose hub never jitters.
 *
 * @param children - The probes.
 * @returns Rerender function.
 */
function renderWithClient(children: React.ReactNode) {
  projectStreamHub(client, { random: () => 0.5 });
  return render(<QueryClientProvider client={client}>{children}</QueryClientProvider>);
}

beforeEach(() => {
  vi.useFakeTimers();
  ControlledSource.opened = [];
  vi.stubGlobal('EventSource', ControlledSource);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});

afterEach(() => {
  cleanup();
  projectStreamHub(client).close();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('useProjectStream', () => {
  it('follows the snapshot, then upserts and removals', () => {
    renderWithClient(<Probe scope={project.id} name="a" />);
    expect(probe('a').dataset.connection).toBe('connecting');
    expect(last().url).toBe(`/api/projects/${project.id}/stream`);

    last().snapshot();
    expect(probe('a').dataset.connection).toBe('live');
    expect(probe('a').dataset.project).toBe('cctf-2');
    expect(probe('a').dataset.archived).toBe('1');
    expect(probe('a').dataset.ids?.split(',')).toHaveLength(9);

    const elf = workerBySlug('elf-run').summary;
    last().frame('session', {
      session: { ...elf, title: 'Footing de l’elfe, v2' },
      archivedSessionCount: 1,
    });
    expect(probe('a').dataset.ids?.split(',')).toHaveLength(9);

    last().frame('session', {
      session: { ...elf, archivedAt: FIXTURE_NOW },
      archivedSessionCount: 2,
    });
    expect(probe('a').dataset.ids).not.toContain(elf.id);
    expect(probe('a').dataset.archived).toBe('2');

    const speed = workerBySlug('speed-trap').summary.id;
    last().frame('session-removed', { sessionId: speed, archivedSessionCount: 2 });
    expect(probe('a').dataset.ids).not.toContain(speed);
    expect(probe('a').dataset.ids?.split(',')).toHaveLength(7);

    last().frame('project', { ...projectSnapshot(project.id)?.project, name: 'cctf-2026' });
    expect(probe('a').dataset.project).toBe('cctf-2026');
  });

  it('skips frames that do not match the protocol', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    renderWithClient(<Probe scope={project.id} name="a" />);
    last().snapshot();
    last().frame('session', { session: { id: 'nope' }, archivedSessionCount: 1 });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(probe('a').dataset.ids?.split(',')).toHaveLength(9);
  });

  it('shares one connection per scope and closes it after the last subscriber leaves', () => {
    const view = renderWithClient(
      <>
        <Probe scope={project.id} name="a" />
        <Probe scope={project.id} name="b" />
        <Probe scope={NO_PROJECT} name="none" />
      </>,
    );
    expect(openedFor(project.id)).toHaveLength(1);
    expect(openedFor(NO_PROJECT)).toHaveLength(1);
    openedFor(project.id)[0]?.snapshot();
    openedFor(NO_PROJECT)[0]?.snapshot(NO_PROJECT);
    expect(probe('b').dataset.ids).toBe(probe('a').dataset.ids);
    expect(probe('none').dataset.ids).toBe(workerBySlug('challenge-list').summary.id);

    // One subscriber left: the connection stays.
    view.rerender(
      <QueryClientProvider client={client}>
        <Probe scope={project.id} name="b" />
      </QueryClientProvider>,
    );
    advance(5000);
    expect(openedFor(project.id)[0]?.readyState).toBe(ControlledSource.OPEN);
    // `none` lost its only subscriber: closed after the linger delay.
    expect(openedFor(NO_PROJECT)[0]?.readyState).toBe(ControlledSource.CLOSED);

    // A remount within the linger delay keeps the same connection.
    view.rerender(<QueryClientProvider client={client}>{null}</QueryClientProvider>);
    advance(500);
    view.rerender(
      <QueryClientProvider client={client}>
        <Probe scope={project.id} name="c" />
      </QueryClientProvider>,
    );
    advance(5000);
    expect(openedFor(project.id)).toHaveLength(1);
    expect(probe('c').dataset.connection).toBe('live');

    view.rerender(<QueryClientProvider client={client}>{null}</QueryClientProvider>);
    advance(999);
    expect(openedFor(project.id)[0]?.readyState).toBe(ControlledSource.OPEN);
    advance(1);
    expect(openedFor(project.id)[0]?.readyState).toBe(ControlledSource.CLOSED);
  });

  it('reconnects with backoff, keeps the data meanwhile and re-checks the login', () => {
    const query = vi.spyOn(client, 'query').mockResolvedValue({ id: 'u', email: 'x' });
    renderWithClient(<Probe scope={project.id} name="a" />);
    last().snapshot();
    const ids = probe('a').dataset.ids;

    last().fail();
    expect(last().readyState).toBe(ControlledSource.CLOSED);
    expect(probe('a').dataset.connection).toBe('reconnecting');
    expect(probe('a').dataset.failures).toBe('1');
    expect(probe('a').dataset.ids).toBe(ids);
    // The login is fetched, not just invalidated: nothing may observe it.
    expect(query).toHaveBeenCalledWith(
      expect.objectContaining({ queryKey: authKeys.me, staleTime: 0 }),
    );

    // 1 s, then 2 s, then 4 s between attempts.
    advance(999);
    expect(ControlledSource.opened).toHaveLength(1);
    advance(1);
    expect(ControlledSource.opened).toHaveLength(2);
    last().fail();
    advance(1999);
    expect(ControlledSource.opened).toHaveLength(2);
    advance(1);
    expect(ControlledSource.opened).toHaveLength(3);
    last().fail();
    expect(probe('a').dataset.failures).toBe('3');
    advance(4000);
    expect(ControlledSource.opened).toHaveLength(4);

    // The new snapshot replaces the data and resets the backoff.
    last().snapshot();
    expect(probe('a').dataset.connection).toBe('live');
    expect(probe('a').dataset.failures).toBe('0');
    last().fail();
    advance(1000);
    expect(ControlledSource.opened).toHaveLength(5);
  });

  it('stops reconnecting once nobody follows the scope', () => {
    const view = renderWithClient(<Probe scope={project.id} name="a" />);
    last().snapshot();
    last().fail();
    view.rerender(<QueryClientProvider client={client}>{null}</QueryClientProvider>);
    advance(60_000);
    expect(ControlledSource.opened).toHaveLength(1);
  });

  it('refreshes only the scope’s archive when a frame changes the archived count', () => {
    const invalidate = vi.spyOn(client, 'invalidateQueries');
    renderWithClient(<Probe scope={project.id} name="a" />);
    last().snapshot();
    expect(invalidate).not.toHaveBeenCalled();
    const elf = workerBySlug('elf-run').summary;
    last().frame('session', { session: elf, archivedSessionCount: 1 });
    expect(invalidate).not.toHaveBeenCalled();
    last().frame('session', {
      session: { ...elf, archivedAt: FIXTURE_NOW },
      archivedSessionCount: 2,
    });
    expect(invalidate.mock.calls).toEqual([[{ queryKey: projectKeys.archived(project.id) }]]);
  });

  it('applies mutation answers ahead of the stream', () => {
    renderWithClient(<Probe scope={project.id} name="a" />);
    last().snapshot();
    const hub = projectStreamHub(client);
    const elf = workerBySlug('elf-run').summary;
    act(() => {
      hub.applySession(SessionSummarySchema.parse({ ...elf, archivedAt: FIXTURE_NOW }));
    });
    expect(probe('a').dataset.ids).not.toContain(elf.id);
    act(() => {
      hub.removeSession(project.id, workerBySlug('star-trails').summary.id);
    });
    expect(probe('a').dataset.ids?.split(',')).toHaveLength(7);
  });

  it('ignores a mutation answer older than what the stream sent', () => {
    renderWithClient(<Probe scope={project.id} name="a" />);
    last().snapshot();
    const hub = projectStreamHub(client);
    const elf = workerBySlug('elf-run').summary;
    const at = (minutes: number): string => fixtureTime(120 + minutes);
    // Another client archived it (T+2); this client's pin answer (T+1) arrives later.
    last().frame('session', {
      session: { ...elf, archivedAt: at(2), updatedAt: at(2) },
      archivedSessionCount: 2,
    });
    act(() => {
      hub.applySession(SessionSummarySchema.parse({ ...elf, pinnedAt: at(1), updatedAt: at(1) }));
    });
    expect(probe('a').dataset.ids).not.toContain(elf.id);
    // A newer answer (an unarchive made after it) does apply.
    act(() => {
      hub.applySession(SessionSummarySchema.parse({ ...elf, updatedAt: at(3) }));
    });
    expect(probe('a').dataset.ids).toContain(elf.id);

    // Older than the row the stream holds: ignored too.
    const star = workerBySlug('star-trails').summary;
    last().frame('session', {
      session: { ...star, title: 'Renamed', updatedAt: at(5) },
      archivedSessionCount: 2,
    });
    act(() => {
      hub.applySession(
        SessionSummarySchema.parse({ ...star, archivedAt: at(4), updatedAt: at(4) }),
      );
    });
    expect(probe('a').dataset.ids).toContain(star.id);

    // A deleted session never comes back.
    last().frame('session-removed', { sessionId: star.id, archivedSessionCount: 2 });
    act(() => {
      hub.applySession(SessionSummarySchema.parse({ ...star, updatedAt: at(9) }));
    });
    expect(probe('a').dataset.ids).not.toContain(star.id);
  });

  it('lets the stream decide on a row a newer snapshot left out', () => {
    renderWithClient(<Probe scope={project.id} name="a" />);
    last().snapshot();
    const hub = projectStreamHub(client);
    const elf = workerBySlug('elf-run').summary;
    const at = (minutes: number): string => fixtureTime(120 + minutes);
    // A pin starts, then the stream drops; elf-run is archived elsewhere meanwhile.
    const pinStarted = hub.mark();
    last().fail();
    advance(1000);
    const snapshot = projectSnapshot(project.id)!;
    last().frame('snapshot', {
      ...snapshot,
      sessions: snapshot.sessions.filter((session) => session.id !== elf.id),
      archivedSessionCount: 2,
    });
    expect(probe('a').dataset.ids).not.toContain(elf.id);
    // The pin's late answer does not bring the row back (the server already left it out).
    act(() => {
      hub.applySession(
        SessionSummarySchema.parse({ ...elf, pinnedAt: at(1), updatedAt: at(1) }),
        pinStarted,
      );
    });
    expect(probe('a').dataset.ids).not.toContain(elf.id);
    // A change started after that snapshot (an unarchive) applies at once.
    const unarchiveStarted = hub.mark();
    act(() => {
      hub.applySession(SessionSummarySchema.parse({ ...elf, updatedAt: at(3) }), unarchiveStarted);
    });
    expect(probe('a').dataset.ids).toContain(elf.id);
  });

  it('writes the project of snapshots and project frames into the project queries', () => {
    client.setQueryData(projectKeys.list, [projectSnapshot(project.id)?.project]);
    renderWithClient(<Probe scope={project.id} name="a" />);
    last().snapshot();
    expect(client.getQueryData(projectKeys.project(project.id))).toEqual(
      projectSnapshot(project.id)?.project,
    );
    const archived = { ...projectSnapshot(project.id)?.project, archivedAt: FIXTURE_NOW };
    last().frame('project', archived);
    expect(client.getQueryData(projectKeys.project(project.id))).toEqual(archived);
    expect(client.getQueryData(projectKeys.list)).toEqual([archived]);
  });

  it('invalidates the repositories query when a project frame arrives', () => {
    const key = projectKeys.repositories(project.id);
    renderWithClient(<Probe scope={project.id} name="a" />);
    last().snapshot();
    client.setQueryData(key, []);
    expect(client.getQueryState(key)?.isInvalidated).toBe(false);
    last().frame('project', { ...project, updatedAt: fixtureTime(2) });
    expect(client.getQueryState(key)?.isInvalidated).toBe(true);
  });

  it('opens nothing for a null scope', () => {
    renderWithClient(<Probe scope={null} name="a" />);
    expect(ControlledSource.opened).toHaveLength(0);
    expect(probe('a').dataset.connection).toBe('none');
  });
});

describe('useProjectBoard', () => {
  it('builds the board from the stream, like the server', () => {
    renderWithClient(<BoardProbe />);
    expect(probe('board').dataset.cards).toBe('');
    last().snapshot();
    expect(probe('board').dataset.cards).toBe(
      board.columns.map((column) => column.cards.length).join(','),
    );
    expect(probe('board').dataset.sessions).toBe('9');
  });
});

describe('reconnectDelay', () => {
  it('doubles up to the cap, with a ±20% spread', () => {
    const middle = (): number => 0.5;
    expect(
      [1, 2, 3, 4, 5, 6, 7].map((n) => reconnectDelay(n, DEFAULT_PROJECT_STREAM_BACKOFF, middle)),
    ).toEqual([1000, 2000, 4000, 8000, 16_000, 30_000, 30_000]);
    expect(reconnectDelay(1, DEFAULT_PROJECT_STREAM_BACKOFF, () => 0)).toBe(800);
    expect(reconnectDelay(6, DEFAULT_PROJECT_STREAM_BACKOFF, () => 0.999_999)).toBeLessThanOrEqual(
      36_000,
    );
  });
});
