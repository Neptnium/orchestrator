// @vitest-environment jsdom
import { SessionSummarySchema, sessionDisplayTitle } from '@app/protocol';
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  field,
  hasText,
  named,
  renderApp,
  settle,
  typeInto,
  waitFor,
  type RenderedApp,
} from '../../../test/app';
import { cleanup, click, focused, press } from '../../../test/dom';
import {
  CREATED_PROJECT_ID,
  CREATED_SESSION_ID,
  FIXTURE_NOW,
  createdSession,
  fixtureTime,
  project,
  projectRecord,
  projectSnapshot,
  workerBySlug,
  workers,
  type MockRequest,
  type MockResponse,
} from '../../../test/fixtures/v2';
import {
  archivedPersonalSession,
  archivedProject,
} from '../../../test/fixtures/v2/projects/archive-data';
import { shellRoutes } from '../../app/registry';
import { shellRoute } from '../../app/shell-route';
import { PROJECT_BOARD_PATH } from './paths';

/**
 * Tells whether a route is the board's (the board feature registers it; this
 * holds whether it is registered yet or not).
 *
 * @param route - A registered route.
 * @returns True for the route at {@link PROJECT_BOARD_PATH}.
 */
function isBoardRoute(route: { options: object }): boolean {
  return 'path' in route.options && route.options.path === PROJECT_BOARD_PATH;
}

/*
 * These tests cover the projects feature's own pages: without the board's
 * route, `/projects/:id` shows the project's sessions instead of redirecting
 * (the board feature registers it at PROJECT_BOARD_PATH; see
 * project-routes.test.tsx for the redirect).
 */
shellRoute.addChildren(shellRoutes.filter((route) => !isBoardRoute(route)));

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** Freezes `Date` (not the timers) at the fixtures' "now", for relative times. */
function freezeDate(): void {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(FIXTURE_NOW));
}

/**
 * A JSON answer for `respond` overrides.
 *
 * @param value - Body.
 * @returns The response.
 */
function json(value: unknown): MockResponse {
  return { status: 200, contentType: 'application/json', body: JSON.stringify(value) };
}

/** The cctf-2 project page. */
const PROJECT_ROUTE = `/projects/${project.id}`;

/** The sidebar. */
function nav(): HTMLElement {
  const element = document.querySelector<HTMLElement>('nav[aria-label="Main"]');
  if (element === null) throw new Error('No sidebar');
  return element;
}

/**
 * The sidebar row (list item) of a session.
 *
 * @param slug - Fixture slug.
 * @returns The row, or null when it is not shown.
 */
function row(slug: string): HTMLLIElement | null {
  const id = workerBySlug(slug).summary.id;
  return nav().querySelector<HTMLAnchorElement>(`a[href="/sessions/${id}"]`)?.closest('li') ?? null;
}

/**
 * The title of a fixture session.
 *
 * @param slug - Fixture slug.
 * @returns Its display title.
 */
function titleOf(slug: string): string {
  return sessionDisplayTitle(workerBySlug(slug).summary);
}

/** Session ids of the cctf-2 rows, in order. */
function projectRowIds(): string[] {
  const links = nav().querySelectorAll<HTMLAnchorElement>('li a[href^="/sessions/"]');
  return Array.from(links)
    .map((link) => link.getAttribute('href')?.replace('/sessions/', '') ?? '')
    .filter((id) => id !== workerBySlug('challenge-list').summary.id);
}

/**
 * The opened project stream of a scope.
 *
 * @param app - The rendered app.
 * @param scope - Project id or `none`.
 * @returns The newest stream of that scope.
 */
function projectStream(app: RenderedApp, scope: string) {
  const stream = app.projectStreams.filter((s) => s.url === `/api/projects/${scope}/stream`).at(-1);
  if (stream === undefined) throw new Error(`No stream for ${scope}`);
  return stream;
}

describe('projects in the sidebar', () => {
  it('groups sessions: project-less in Sessions, the rest under their project, with board states', async () => {
    await renderApp({ route: PROJECT_ROUTE });
    await waitFor(() => row('sleigh-bus'));
    const groups = Array.from(nav().querySelectorAll('section'));
    expect(groups.map((group) => group.querySelector('h2')?.textContent)).toEqual([
      'Sessions',
      'Projects',
    ]);
    const [sessions, projects] = groups;
    expect(hasText('Liste des challenges', sessions)).toBe(true);
    expect(hasText('(sleigh-bus)', sessions)).toBe(false);
    const sessionArchive = sessions?.querySelector('h2 + div a[aria-label="Archived sessions"]');
    expect(sessionArchive?.getAttribute('href')).toBe('/archived');
    const projectArchive = projects?.querySelector('h2 + div a[aria-label="Archived projects"]');
    expect(projectArchive?.getAttribute('href')).toBe('/projects/archived');

    // The project row: selected on its page, avatar as disclosure, menu.
    const projectLink = named<HTMLAnchorElement>('nav a', 'cctf-2')!;
    expect(projectLink.getAttribute('aria-current')).toBe('page');
    expect(named('nav button', 'Collapse cctf-2')?.getAttribute('aria-expanded')).toBe('true');
    expect(named('nav button', 'cctf-2 actions')?.getAttribute('aria-haspopup')).toBe('menu');
    // The orchestrator feature registers its page: the row has its button (no dot: none works).
    expect(named('nav button', 'Open orchestrator')).not.toBeNull();

    // Workers on the board show their board state; six rows, newest first.
    expect(projectRowIds()).toHaveLength(6);
    expect(row('sleigh-bus')?.textContent).toContain('Awaiting review');
    expect(row('toy-debug-port')?.textContent).toContain('Needs your input');
    expect(row('reindeer-tracker')?.textContent).toContain('Fixing CI failures');
    expect(row('speed-trap')?.textContent).toContain('Checks running');
    expect(row('santa-badge')?.querySelector('.shimmer')).not.toBeNull();
    expect(row('sleigh-bus')?.querySelector('.shimmer')).toBeNull();
    expect(hasText('Show 3 more', projects)).toBe(true);
  });

  it('opens at most one stream per tab: none of its own, the page project stream shared', async () => {
    // Home: nothing streams; every list is polled.
    const app = await renderApp({ route: '/' });
    await waitFor(() => row('sleigh-bus'));
    await settle();
    expect(app.projectStreams).toHaveLength(0);
    expect(
      app.requests.some((request) => request.path === '/api/sessions' && request.method === 'GET'),
    ).toBe(true);

    // A session page holds its session stream: the sidebar keeps polling.
    click(row('sleigh-bus')!.querySelector('a')!);
    await waitFor(() => app.streams.length === 1);
    await settle();
    expect(app.projectStreams).toHaveLength(0);

    // The project page opens the project's stream; the sidebar follows the same one.
    click(named<HTMLAnchorElement>('nav a', 'cctf-2')!);
    await waitFor(() => app.projectStreams.length === 1);
    await settle();
    expect(app.projectStreams.map((stream) => stream.url)).toEqual([
      `/api/projects/${project.id}/stream`,
    ]);
    expect(app.streams.every((stream) => stream.closed())).toBe(true);
  });

  it('applies project frames to the project queries: an archived project leaves the sidebar', async () => {
    const app = await renderApp({ route: PROJECT_ROUTE });
    await waitFor(() => named<HTMLButtonElement>('header button', 'New task')?.disabled === false);
    act(() => {
      projectStream(app, project.id).send('project', {
        ...projectRecord(),
        archivedAt: FIXTURE_NOW,
      });
    });
    await waitFor(() => named('nav a', 'cctf-2') === null);
    expect(named<HTMLButtonElement>('header button', 'New task')?.disabled).toBe(true);
    expect(hasText('This project is archived', document.querySelector('main')!)).toBe(true);
  });

  it('keeps a streamed project over an older fetch that answers later', async () => {
    // The page's GET of the project is slow; the stream says it was archived meanwhile.
    let release: (response: MockResponse) => void = () => undefined;
    let held = false;
    const app = await renderApp({
      route: PROJECT_ROUTE,
      respond: (request) => {
        if (
          held ||
          request.method !== 'GET' ||
          request.pathname !== `/api/projects/${project.id}`
        ) {
          return undefined;
        }
        held = true;
        return new Promise<MockResponse>((resolve) => {
          release = resolve;
        });
      },
    });
    await waitFor(() => named<HTMLButtonElement>('header button', 'New task')?.disabled === false);
    act(() => {
      projectStream(app, project.id).send('project', {
        ...projectRecord(),
        archivedAt: FIXTURE_NOW,
        updatedAt: FIXTURE_NOW,
      });
    });
    await waitFor(() => named<HTMLButtonElement>('header button', 'New task')?.disabled === true);
    act(() => {
      release(json(projectRecord()));
    });
    await settle();
    expect(named<HTMLButtonElement>('header button', 'New task')?.disabled).toBe(true);
    expect(named('nav a', 'cctf-2')).toBeNull();
  });

  it('follows the project stream: upserts, archives, removals and new sessions', async () => {
    const app = await renderApp({ route: PROJECT_ROUTE });
    await waitFor(() => row('toy-debug-port'));
    const stream = projectStream(app, project.id);
    const toy = workerBySlug('toy-debug-port').summary;

    act(() => {
      stream.send('session', {
        session: { ...toy, status: 'running', activity: 'working' },
        archivedSessionCount: 1,
      });
    });
    await waitFor(() => row('toy-debug-port')?.textContent.includes('Working'));

    act(() => {
      stream.send('session', {
        session: { ...toy, archivedAt: FIXTURE_NOW },
        archivedSessionCount: 2,
      });
    });
    await waitFor(() => row('toy-debug-port') === null);

    const sleigh = workerBySlug('sleigh-bus').summary.id;
    act(() => {
      stream.send('session-removed', { sessionId: sleigh, archivedSessionCount: 2 });
    });
    await waitFor(() => row('sleigh-bus') === null);

    const created = SessionSummarySchema.parse({
      ...workerBySlug('elf-run').summary,
      id: CREATED_SESSION_ID,
      title: 'Forensics easy : boule à neige (snow-globe)',
      createdAt: FIXTURE_NOW,
    });
    act(() => {
      stream.send('session', { session: created, archivedSessionCount: 2 });
    });
    await waitFor(() => projectRowIds()[0] === CREATED_SESSION_ID);
    expect(hasText('Forensics easy : boule à neige (snow-globe)', nav())).toBe(true);
  });

  it('pins a session: it moves first and keeps focus on its actions menu', async () => {
    const app = await renderApp({ route: PROJECT_ROUTE });
    const santa = workerBySlug('santa-badge').summary;
    const trigger = await waitFor(() =>
      named<HTMLButtonElement>('nav button', `${titleOf('santa-badge')} actions`),
    );
    trigger.focus();
    press(trigger, 'ArrowDown');
    const pin = await waitFor(() =>
      Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find(
        (entry) => entry.textContent === 'Pin session',
      ),
    );
    press(pin, 'Enter');
    await waitFor(() => projectRowIds()[0] === santa.id);
    expect(app.requests.find((request) => request.method === 'PUT')).toEqual({
      method: 'PUT',
      path: `/api/pins/session/${santa.id}`,
      body: {},
    });
    await waitFor(() => focused() === trigger);
    expect(row('santa-badge')?.textContent).toContain('pinned');
  });

  it('archives a session: the row leaves and focus moves to the next row', async () => {
    const app = await renderApp({ route: PROJECT_ROUTE });
    await waitFor(() => row('toy-debug-port'));
    const toy = workerBySlug('toy-debug-port').summary;
    const nextLink = row('santa-badge')?.querySelector('a');
    const archive = named<HTMLButtonElement>('nav button', `Archive ${titleOf('toy-debug-port')}`)!;
    archive.focus();
    click(archive);
    await waitFor(() => row('toy-debug-port') === null);
    expect(app.requests.find((request) => request.method === 'PATCH')).toEqual({
      method: 'PATCH',
      path: `/api/sessions/${toy.id}`,
      body: { archived: true },
    });
    await waitFor(() => focused() === nextLink);
  });

  it('shows the hover card at once on keyboard focus, with branch, pull request and state', async () => {
    freezeDate();
    localStorage.setItem(`shell.sessions.${project.id}.showAll`, 'true');
    await renderApp({ route: PROJECT_ROUTE });
    const link = await waitFor(() => row('star-trails')?.querySelector('a'));
    act(() => {
      link.focus();
    });
    const id = await waitFor(() => link.getAttribute('aria-describedby'));
    const card = document.getElementById(id)!;
    expect(card.textContent).toContain(titleOf('star-trails'));
    expect(card.textContent).toContain('ao/star-trails/root');
    expect(card.textContent).toContain('Pull request #96');
    expect(card.textContent).toContain('Awaiting review');
    expect(card.textContent).toContain('12m ago');
    // The hover buttons follow the link in tab order.
    const buttons = Array.from(row('star-trails')!.querySelectorAll('button'));
    expect(buttons.map((button) => button.getAttribute('aria-label'))).toEqual([
      `${titleOf('star-trails')} actions`,
      `Archive ${titleOf('star-trails')}`,
    ]);
    press(link, 'Escape');
    await waitFor(() => document.getElementById(id) === null);
  });

  it('collapses a project and shows more sessions, remembering both', async () => {
    await renderApp({ route: PROJECT_ROUTE });
    await waitFor(() => row('sleigh-bus'));
    const more = named<HTMLButtonElement>('nav button', 'Show 3 more')!;
    expect(more.getAttribute('aria-expanded')).toBe('false');
    click(more);
    await waitFor(() => row('elf-run'));
    expect(projectRowIds()).toHaveLength(9);
    expect(named('nav button', 'Show less')?.getAttribute('aria-expanded')).toBe('true');
    expect(localStorage.getItem(`shell.sessions.${project.id}.showAll`)).toBe('true');

    const toggle = named<HTMLButtonElement>('nav button', 'Collapse cctf-2')!;
    click(toggle);
    await waitFor(() => row('sleigh-bus') === null);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.getAttribute('aria-label')).toBe('Expand cctf-2');
    expect(localStorage.getItem(`shell.project.${project.id}.open`)).toBe('false');
    click(toggle);
    await waitFor(() => row('sleigh-bus'));
  });

  it('always shows the open session, even past the first rows', async () => {
    await renderApp({ route: `/sessions/${workerBySlug('elf-run').summary.id}` });
    const elf = await waitFor(() => row('elf-run')?.querySelector('a'));
    expect(elf.getAttribute('aria-current')).toBe('page');
    expect(projectRowIds()).toHaveLength(7);
  });

  it('shows only its header when there are no personal sessions', async () => {
    await renderApp({ route: '/', mock: { emptyPersonalSessions: true } });
    const archive = await waitFor(() => named<HTMLAnchorElement>('nav a', 'Archived sessions'));
    const section = archive.closest('section')!;
    await waitFor(() => !hasText('Loading sessions…', section));
    expect(section.textContent.trim()).toBe('Sessions');
    expect(section.querySelector('ul')).toBeNull();
  });

  it('moves the row actions into a menu on phones', async () => {
    const app = await renderApp({ route: '/', mobile: true });
    click(named<HTMLButtonElement>('button', 'Open navigation')!);
    const trigger = await waitFor(() =>
      named<HTMLButtonElement>('[role="dialog"] button', `${titleOf('sleigh-bus')} actions`),
    );
    expect(named('[role="dialog"] button', `Pin ${titleOf('sleigh-bus')}`)).toBeNull();
    click(trigger);
    const archive = await waitFor(() =>
      Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find(
        (entry) => entry.textContent === 'Archive',
      ),
    );
    click(archive);
    await waitFor(() => app.requests.some((request) => request.method === 'PATCH'));
    expect(app.requests.find((request) => request.method === 'PATCH')?.body).toEqual({
      archived: true,
    });
  });
});

describe('archived sessions page', () => {
  it('keeps a newly archived project session out of the global archive', async () => {
    const toy = workerBySlug('toy-debug-port').summary;
    const archiveScopes = new Set<string | null>();
    let archived = false;
    const app = await renderApp({
      route: PROJECT_ROUTE,
      respond: (request) => {
        if (request.method === 'PATCH') archived = true;
        if (request.searchParams.get('archived') === 'true') {
          const scope = request.searchParams.get('projectId');
          archiveScopes.add(scope);
          return json(
            archived && (scope === null || scope === toy.projectId)
              ? [{ ...toy, archivedAt: FIXTURE_NOW, updatedAt: FIXTURE_NOW }]
              : [],
          );
        }
        return undefined;
      },
    });
    const archive = await waitFor(() =>
      named<HTMLButtonElement>('nav button', `Archive ${titleOf('toy-debug-port')}`),
    );
    click(archive);
    await waitFor(() => row('toy-debug-port') === null);

    click(named<HTMLAnchorElement>('nav a', 'Archived sessions')!);
    await waitFor(() => app.router.state.location.pathname === '/archived');
    await waitFor(() => hasText('No archived sessions.', document.querySelector('main')!));
    expect(named('main button', `Unarchive ${titleOf('toy-debug-port')}`)).toBeNull();

    click(named<HTMLButtonElement>('nav button', 'cctf-2 actions')!);
    const entries = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]'));
    const settingsIndex = entries.findIndex((entry) => entry.textContent === 'Project settings');
    expect(settingsIndex).toBeGreaterThanOrEqual(0);
    const archiveEntry = entries[settingsIndex + 1]!;
    expect(archiveEntry.textContent).toBe('Archived sessions');
    expect(entries.some((entry) => entry.textContent === 'Archive project')).toBe(false);
    click(archiveEntry);

    await waitFor(() => app.router.state.location.pathname === `${PROJECT_ROUTE}/archived`);
    await waitFor(() => named('main button', `Unarchive ${titleOf('toy-debug-port')}`));
    expect(archiveScopes).toEqual(new Set(['none', project.id]));
  });

  it('lists only the project archive and unarchives a session', async () => {
    freezeDate();
    let restored = false;
    const app = await renderApp({
      route: `${PROJECT_ROUTE}/archived`,
      mock: { personalArchive: true },
      respond: (request) => {
        if (request.method === 'PATCH') restored = true;
        return restored && request.searchParams.get('archived') === 'true' ? json([]) : undefined;
      },
    });
    const gift = workerBySlug('gift-wrap');
    const unarchive = await waitFor(() =>
      named<HTMLButtonElement>('main button:not([disabled])', `Unarchive ${gift.title}`),
    );
    const main = document.querySelector('main')!;
    expect(hasText('cctf-2', main)).toBe(true);
    expect(hasText('45m ago', main)).toBe(true);
    expect(hasText(archivedPersonalSession.title!, main)).toBe(false);
    unarchive.focus();
    click(unarchive);
    await waitFor(() => hasText('No archived sessions.', main));
    // The last row left: focus goes to the page heading.
    await waitFor(() => focused()?.id === 'archived-heading');
    expect(app.requests.find((request) => request.method === 'PATCH')).toEqual({
      method: 'PATCH',
      path: `/api/sessions/${gift.summary.id}`,
      body: { archived: false },
    });
  });

  it('filters a legacy server response to personal archived sessions', async () => {
    const gift = workerBySlug('gift-wrap');
    await renderApp({
      route: '/archived',
      respond: (request) =>
        request.searchParams.get('archived') === 'true'
          ? json([gift.summary, archivedPersonalSession, workerBySlug('toy-debug-port').summary])
          : undefined,
    });
    await waitFor(() => hasText(archivedPersonalSession.title!, document.querySelector('main')!));
    expect(hasText(gift.title, document.querySelector('main')!)).toBe(false);
    expect(hasText(titleOf('toy-debug-port'), document.querySelector('main')!)).toBe(false);
  });

  it('opens the project archive from the sidebar and unarchives a project', async () => {
    let restored = false;
    const app = await renderApp({
      route: '/',
      mock: { sampleProject: archivedProject },
      respond: (request) => {
        if (request.method === 'PATCH') restored = true;
        if (restored && request.method === 'GET' && request.pathname === '/api/projects') {
          return json([{ ...projectRecord(), updatedAt: archivedProject.updatedAt }]);
        }
        return undefined;
      },
    });
    const open = await waitFor(() => named<HTMLAnchorElement>('nav a', 'Archived projects'));
    click(open);
    const unarchive = await waitFor(() =>
      named<HTMLButtonElement>('main button:not([disabled])', 'Unarchive cctf-2'),
    );
    unarchive.focus();
    click(unarchive);
    await waitFor(() => hasText('No archived projects.', document.querySelector('main')!));
    expect(app.requests.find((request) => request.method === 'PATCH')).toEqual({
      method: 'PATCH',
      path: `/api/projects/${project.id}`,
      body: { archived: false },
    });
    expect(named('nav a', 'cctf-2')).not.toBeNull();
    await waitFor(() => focused()?.id === 'archived-heading');
  });

  it('shows an error when the list cannot load', async () => {
    await renderApp({
      route: '/archived',
      respond: (request) =>
        request.searchParams.get('archived') === 'true'
          ? { status: 500, contentType: 'application/json', body: '{"message":"Database down"}' }
          : undefined,
    });
    await waitFor(() => hasText('Could not load archived sessions: Database down'));
  });
});

describe('project page', () => {
  it('lists the project sessions live with their states', async () => {
    await renderApp({ route: PROJECT_ROUTE });
    const main = document.querySelector('main')!;
    await waitFor(() => hasText('OSINT easy : footing de l', main));
    expect(document.querySelector('header h1')?.textContent).toContain('cctf-2');
    expect(main.querySelectorAll('li')).toHaveLength(9);
    expect(hasText('https://git.example.com/you/cctf-2.git', main)).toBe(true);
    expect(document.title).toContain('cctf-2');
  });

  it('shows a restore at once, even while the project stream reconnects', async () => {
    const archived = { ...projectRecord(), archivedAt: fixtureTime(60) };
    const snapshot = projectSnapshot(project.id)!;
    const app = await renderApp({
      route: PROJECT_ROUTE,
      projectStreams: { [project.id]: { ...snapshot, project: archived } },
      respond: (request) => {
        if (request.method !== 'GET') return undefined;
        if (request.pathname === `/api/projects/${project.id}`) return json(archived);
        if (request.pathname === '/api/projects') return json([archived]);
        return undefined;
      },
    });
    const main = document.querySelector('main')!;
    await waitFor(() => hasText('This project is archived', main));
    expect(named<HTMLButtonElement>('header button', 'New task')?.disabled).toBe(true);
    // The stream drops; REST still works and the restore answers (newer record).
    act(() => {
      projectStream(app, project.id).fail();
    });
    click(named<HTMLButtonElement>('main button', 'Restore project')!);
    await waitFor(() => !hasText('This project is archived', main));
    expect(named<HTMLButtonElement>('header button', 'New task')?.disabled).toBe(false);
    // The reconnection's snapshot is older than the restore: it does not undo it.
    await waitFor(() => app.projectStreams.length === 2, 3000);
    await settle();
    expect(hasText('This project is archived', main)).toBe(false);
    expect(named('nav a', 'cctf-2')).not.toBeNull();
  });

  it('says when the project does not exist', async () => {
    await renderApp({ route: '/projects/00000005-0000-4000-8000-0000000000ff' });
    await waitFor(() => hasText('This project does not exist.'));
  });
});

describe('creating', () => {
  it('sends private visibility from the new project dialog', async () => {
    const app = await renderApp({ route: '/' });
    click(await waitFor(() => named<HTMLButtonElement>('nav button', 'Add project')));
    const dialog = await waitFor(() => document.querySelector('[role="dialog"]'));
    const publicOption = dialog.querySelector<HTMLInputElement>('input[value="public"]')!;
    expect(publicOption.checked).toBe(true);
    typeInto(field('Name')!, 'Private project');
    typeInto(field('Repository')!, 'https://git.example.com/you/project.git');
    click(dialog.querySelector<HTMLInputElement>('input[value="private"]')!);
    click(named<HTMLButtonElement>('[role="dialog"] button', 'Create project')!);
    await waitFor(() => app.router.state.location.pathname === `/projects/${CREATED_PROJECT_ID}`);
    expect(app.requests.find((request) => request.method === 'POST')).toMatchObject({
      path: '/api/projects',
      body: { visibility: 'private' },
    });
  });

  it('creates a project from the Projects group and opens it', async () => {
    const app = await renderApp({ route: '/' });
    click(await waitFor(() => named<HTMLButtonElement>('nav button', 'Add project')));
    const dialog = await waitFor(() => document.querySelector('[role="dialog"]'));
    expect(dialog.textContent).toContain('New project');
    expect(focused()).toBe(field('Name'));

    typeInto(field('Repository')!, 'http://insecure.example.com/x.git');
    const submit = named<HTMLButtonElement>('[role="dialog"] button', 'Create project')!;
    submit.focus();
    click(submit);
    await waitFor(() => field('Name')?.getAttribute('aria-invalid') === 'true');
    expect(focused()).toBe(field('Name'));

    typeInto(field('Name')!, 'cctf-3');
    typeInto(field('Repository')!, 'http://insecure.example.com/x.git');
    click(named<HTMLButtonElement>('[role="dialog"] button', 'Create project')!);
    await waitFor(() =>
      hasText('Enter a valid repository URL or full name, branch, and workspace folder.'),
    );
    const repository = field('Repository')!;
    expect(focused()).toBe(repository);
    expect(repository.getAttribute('aria-invalid')).toBe('true');
    const descriptions = repository.getAttribute('aria-describedby')!.split(' ');
    expect(descriptions.map((id) => document.getElementById(id)?.textContent)).toEqual([
      'Enter a valid repository URL or full name, branch, and workspace folder.',
    ]);
    expect(app.requests.some((request) => request.method === 'POST')).toBe(false);

    typeInto(field('Repository')!, 'https://git.example.com/you/cctf-3.git');
    const teal = Array.from(dialog.querySelectorAll<HTMLInputElement>('input[type="radio"]')).find(
      (input) => input.value === '#22a6a1',
    )!;
    click(teal);
    click(named<HTMLButtonElement>('[role="dialog"] button', 'Create project')!);
    await waitFor(() => app.router.state.location.pathname === `/projects/${CREATED_PROJECT_ID}`);
    expect(app.requests.find((request) => request.method === 'POST')).toEqual({
      method: 'POST',
      path: '/api/projects',
      body: {
        name: 'cctf-3',
        repoUrl: 'https://git.example.com/you/cctf-3.git',
        repositories: [{ repoUrl: 'https://git.example.com/you/cctf-3.git', primary: true }],
        branchPrefix: 'orch',
        color: '#22a6a1',
      },
    });
  });

  it('places a repository validation error on the invalid secondary checkout', async () => {
    await renderApp({ route: '/' });
    click(await waitFor(() => named<HTMLButtonElement>('nav button', 'Add project')));
    const dialog = await waitFor(() => document.querySelector('[role="dialog"]'));
    typeInto(field('Name')!, 'Frontend and backend');
    typeInto(field('Repository')!, 'https://git.example.com/team/front.git');
    click(named<HTMLButtonElement>('[role="dialog"] button', 'Add repository')!);
    const [primary, secondary] = Array.from(
      dialog.querySelectorAll<HTMLInputElement>('input[type="url"]'),
    );
    if (primary === undefined || secondary === undefined)
      throw new Error('Expected two repositories');
    typeInto(secondary, 'http://git.example.com/team/back.git');
    click(named<HTMLButtonElement>('[role="dialog"] button', 'Create project')!);
    await waitFor(() => secondary.getAttribute('aria-invalid') === 'true');
    expect(primary.getAttribute('aria-invalid')).not.toBe('true');
    expect(focused()).toBe(secondary);
  });

  it('starts a worker in the project from "+ Task" and opens it', async () => {
    // Like the server: once created, the worker is in the project's list.
    let created: unknown = null;
    const app = await renderApp({
      route: PROJECT_ROUTE,
      respond: (request) => {
        if (request.method === 'POST' && request.pathname === '/api/sessions') {
          created = createdSession(request.body);
          return undefined;
        }
        if (created !== null && request.searchParams.get('projectId') === project.id) {
          const listed = workers.map((fixture) => fixture.summary);
          return json([created, ...listed.filter((summary) => summary.projectId === project.id)]);
        }
        return undefined;
      },
    });
    const add = await waitFor(() => {
      const button = named<HTMLButtonElement>('header button', 'New task');
      return button !== null && !button.disabled ? button : null;
    });
    add.focus();
    click(add);
    const dialog = await waitFor(() => document.querySelector('[role="dialog"]'));
    expect(dialog.textContent).toContain('cctf-2');
    expect(focused()).toBe(field('Task'));

    click(named<HTMLButtonElement>('[role="dialog"] button', 'Start task')!);
    await waitFor(() => hasText('Describe the task'));

    typeInto(field('Task')!, 'Forensics easy : boule à neige');
    await waitFor(() => hasText('Branch ao/forensics-easy-boule-a-neige/root, from main.'));
    click(named<HTMLButtonElement>('[role="dialog"] button', 'Start task')!);
    await waitFor(() => app.router.state.location.pathname === `/sessions/${CREATED_SESSION_ID}`);
    expect(app.requests.find((request) => request.method === 'POST')).toEqual({
      method: 'POST',
      path: '/api/sessions',
      body: {
        name: 'forensics-easy-boule-a-neige',
        title: 'Forensics easy : boule à neige',
        projectId: project.id,
        role: 'worker',
        driver: 'fake',
      },
    });
    await settle();
    // The new worker is in the project's list at once.
    expect(hasText('Forensics easy : boule à neige', nav())).toBe(true);
  });

  it('cannot close the project dialog while the project is being created', async () => {
    let answer: (response: MockResponse) => void = () => undefined;
    const app = await renderApp({
      route: '/',
      respond: (request) =>
        request.method === 'POST' && request.pathname === '/api/projects'
          ? new Promise<MockResponse>((resolve) => {
              answer = resolve;
            })
          : undefined,
    });
    click(await waitFor(() => named<HTMLButtonElement>('nav button', 'Add project')));
    await waitFor(() => field('Name'));
    typeInto(field('Name')!, 'cctf-3');
    typeInto(field('Repository')!, 'https://git.example.com/you/cctf-3.git');
    click(named<HTMLButtonElement>('[role="dialog"] button', 'Create project')!);
    await waitFor(() => hasText('Creating…'));
    press(document.querySelector('[role="dialog"]')!, 'Escape');
    expect(named<HTMLButtonElement>('[role="dialog"] button', 'Cancel')?.disabled).toBe(true);
    // One way out: the footer Cancel, no corner close beside it.
    expect(named('[role="dialog"] button', 'Close')).toBeNull();
    await settle();
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();

    act(() => {
      answer({
        status: 201,
        contentType: 'application/json',
        body: JSON.stringify({ ...projectRecord(), id: CREATED_PROJECT_ID, name: 'cctf-3' }),
      });
    });
    await waitFor(() => app.router.state.location.pathname === `/projects/${CREATED_PROJECT_ID}`);
    await waitFor(() => document.querySelector('[role="dialog"]') === null);
  });

  it('keeps a "+ Task" dialog opened from the phone drawer when the drawer goes away', async () => {
    const app = await renderApp({ route: '/', mobile: true });
    click(named<HTMLButtonElement>('button', 'Open navigation')!);
    click(
      await waitFor(() => named<HTMLButtonElement>('[role="dialog"] button', 'cctf-2 actions')),
    );
    const item = await waitFor(() =>
      Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find(
        (entry) => entry.textContent === 'New task',
      ),
    );
    click(item);
    await waitFor(() => field('Task'));
    typeInto(field('Task')!, 'Web easy : la hotte');
    // Rotating the phone leaves the phone layout: the drawer (and its rows) go away.
    app.resize(1000);
    await waitFor(
      () => document.querySelector('[role="dialog"][aria-label="Navigation"]') === null,
    );
    expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
    expect(field<HTMLInputElement>('Task')?.value).toBe('Web easy : la hotte');
    click(named<HTMLButtonElement>('[role="dialog"] button', 'Start task')!);
    await waitFor(() => app.router.state.location.pathname === `/sessions/${CREATED_SESSION_ID}`);
  });
});

describe('a server without the projects API (before #18)', () => {
  /**
   * Answers like the server before the projects routes: 404 for them and for
   * `PATCH /api/sessions/:id`, and a session list that ignores its query (no
   * projects, nothing archived).
   *
   * @param request - The request.
   * @returns The old server's answer, or undefined for the mock's.
   */
  function oldServer(request: MockRequest): MockResponse | undefined {
    const notFound: MockResponse = {
      status: 404,
      contentType: 'application/json',
      body: JSON.stringify({ statusCode: 404, error: 'Not Found', message: 'Cannot GET' }),
    };
    if (request.pathname.startsWith('/api/projects')) return notFound;
    if (request.method === 'PATCH') return notFound;
    if (request.method === 'GET' && request.pathname === '/api/sessions') {
      return json(
        workers.map((fixture) => ({
          ...fixture.summary,
          projectId: null,
          archivedAt: null,
          // One session has ended: the old sidebar could delete it.
          ...(fixture.slug === 'elf-run' ? { status: 'stopped', activity: 'stopped' } : {}),
        })),
      );
    }
    return undefined;
  }

  it('keeps the old session list, with delete, without projects, streams or pin', async () => {
    const app = await renderApp({ route: '/', respond: oldServer, projectStreams: {} });
    await waitFor(() => nav().querySelectorAll('a[href^="/sessions/"]').length === workers.length);
    await settle();
    // The session feature's list: ended sessions can be deleted from the sidebar.
    expect(named('nav button', `Delete ${titleOf('elf-run')}`)).not.toBeNull();
    expect(Array.from(nav().querySelectorAll('h2')).map((h) => h.textContent)).toEqual([
      'Sessions',
    ]);
    expect(app.projectStreams).toHaveLength(0);
    expect(nav().querySelector('a[href="/archived"]')).toBeNull();
    expect(nav().querySelector('button[aria-label^="Pin "]')).toBeNull();
    expect(nav().querySelector('button[aria-label^="Archive "]')).toBeNull();
    expect(hasText('Could not load', nav())).toBe(false);
  });

  it('never shows ordinary sessions as archived', async () => {
    await renderApp({ route: '/archived', respond: oldServer, projectStreams: {} });
    await waitFor(() => hasText('No archived sessions.', document.querySelector('main')!));
  });
});
