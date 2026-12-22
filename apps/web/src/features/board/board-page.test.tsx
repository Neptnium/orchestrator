// @vitest-environment jsdom
import { BOARD_STATE_INFO, type SessionSummary } from '@app/protocol';
import { act } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  hasText,
  named,
  renderApp,
  settle,
  typeInto,
  waitFor,
  type FakeStream,
} from '../../../test/app';
import { button, cleanup, click, focused, press, render } from '../../../test/dom';
import {
  FIXTURE_NOW,
  LONG_TITLE,
  emptyProject,
  fixtureId,
  project,
  projectRecord,
  projectSnapshot,
  stateWorkers,
  statesProject,
  projectStreams as fixtureProjectStreams,
  workerBySlug,
  type MockRequest,
  type MockResponse,
} from '../../../test/fixtures/v2';
import { json } from '../../../test/fixtures/v2/responses';
import { TONE_TEXT_CLASS } from '../../ui/tone';
import { boardStatePresentation } from './board-state';
import { BoardColumn } from './BoardColumn';

beforeAll(() => {
  // jsdom has no layout: the phone tab strip scrolls its selected tab into view.
  Element.prototype.scrollIntoView = () => undefined;
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

/**
 * Path of a project's board.
 *
 * @param projectId - Project id.
 * @returns The path.
 */
function boardPath(projectId: string): string {
  return `/projects/${projectId}/board`;
}

/** Every card link on the page, in document order. */
function cards(root: ParentNode = document): HTMLAnchorElement[] {
  return Array.from(root.querySelectorAll<HTMLAnchorElement>('a[data-board-card]'));
}

/**
 * The whole card around a card link: the link is stretched over it, while
 * the pull request number is a link of its own beside it.
 *
 * @param link - A card link.
 * @returns The card.
 */
function cardBody(link: HTMLElement): HTMLElement {
  return link.closest<HTMLElement>('[data-board-card-root]')!;
}

/** The desktop column whose accessible name starts with a stage label. */
function column(label: string): HTMLElement {
  const found = Array.from(
    document.querySelectorAll<HTMLElement>('section[data-board-stage]'),
  ).find((section) => (section.getAttribute('aria-label') ?? '').startsWith(`${label},`));
  if (found === undefined) throw new Error(`No column "${label}"`);
  return found;
}

/** Accessible names of the desktop columns, in order. */
function columnNames(): string[] {
  return Array.from(document.querySelectorAll('section[data-board-stage]')).map(
    (section) => section.getAttribute('aria-label') ?? '',
  );
}

/** The text of the elements an attribute lists by id. */
function textOf(element: Element, attribute: string): string {
  return (element.getAttribute(attribute) ?? '')
    .split(' ')
    .map((id) => document.getElementById(id)?.textContent ?? '')
    .join(' | ');
}

/** A card's accessible name (its title). */
function cardName(card: Element): string {
  return textOf(card, 'aria-labelledby');
}

/** The card of a session, or null. */
function cardOf(sessionId: string): HTMLAnchorElement | null {
  return cards().find((card) => card.getAttribute('data-session-id') === sessionId) ?? null;
}

/** The card of a cctf-2 fixture worker. */
function workerCard(slug: string): HTMLAnchorElement {
  const card = cardOf(workerBySlug(slug).summary.id);
  if (card === null) throw new Error(`No card for ${slug}`);
  return card;
}

/** Titles of the cards in a column. */
function titlesIn(label: string): string[] {
  return cards(column(label)).map(cardName);
}

/** The board's search input. */
function searchInput(): HTMLInputElement {
  const input = document.querySelector<HTMLInputElement>(
    'input[aria-label="Search through board"]',
  );
  if (input === null) throw new Error('No search field');
  return input;
}

/** Text of every polite status region. */
function statusText(): string {
  return Array.from(document.querySelectorAll('[role="status"]'))
    .map((element) => element.textContent)
    .join(' ');
}

/** The open project stream of a project. */
function projectStream(streams: readonly FakeStream[], projectId: string): FakeStream {
  const stream = streams.find(
    (candidate) => candidate.url === `/api/projects/${projectId}/stream` && !candidate.closed(),
  );
  if (stream === undefined) throw new Error(`No open stream for ${projectId}`);
  return stream;
}

/** Sends a session's new state on a project stream, as the server does. */
async function pushSession(stream: FakeStream, session: SessionSummary): Promise<void> {
  stream.send('session', { session, archivedSessionCount: 1 });
  await settle();
}

/** star-trails once its review is approved: it moves from In review to Ready. */
function approvedStarTrails(): SessionSummary {
  const summary = workerBySlug('star-trails').summary;
  return { ...summary, pullRequest: { ...summary.pullRequest!, review: 'approved' } };
}

/** Renders the cctf-2 board and waits for its cards. */
async function renderBoard(options: { mobile?: boolean } = {}) {
  const app = await renderApp({ route: boardPath(project.id), mobile: options.mobile });
  await waitFor(() => cards().length > 0);
  return app;
}

describe('board page', () => {
  it('switches by board width, keeps desktop search and restores the chosen stage', async () => {
    let reportWidth: (() => void) | undefined;
    let width = 460;
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: () => void) {
          this.callback = callback;
        }
        callback: () => void;
        observe(element: HTMLElement) {
          if (element.parentElement?.id !== 'main') return;
          element.getBoundingClientRect = () => new DOMRect(0, 0, width, 460);
          reportWidth = this.callback;
        }
        disconnect() {}
      },
    );
    await renderBoard();
    expect(columnNames()).toHaveLength(0);
    const stage = await waitFor(() =>
      document.querySelector<HTMLButtonElement>('[role="tab"][id$="-ready"]'),
    );
    click(stage);
    typeInto(searchInput(), 'no matching session');
    const panel = document.querySelector('[role="tabpanel"]');
    expect(panel?.getAttribute('data-board-stage')).toBe('ready');
    expect(panel?.textContent.trim()).toBe('');

    width = 960;
    act(() => reportWidth?.());
    expect(columnNames()).toHaveLength(4);
    width = 959;
    act(() => reportWidth?.());
    expect(document.querySelector('[role="tab"][aria-selected="true"]')).toBe(
      document.querySelector('[role="tab"][id$="-ready"]'),
    );
    expect(searchInput().value).toBe('no matching session');
  });

  it('shows the cctf-2 workers in four columns, as V2Board.html', async () => {
    await renderBoard();
    expect(document.querySelector('h1')?.textContent).toBe('Board');
    expect(document.title.startsWith('Board · cctf-2 · ')).toBe(true);
    expect(columnNames()).toEqual([
      'Building, 4 sessions',
      'Validating, 1 session',
      'In review, 3 sessions',
      'Ready, 1 session',
    ]);
    expect(titlesIn('Building')).toEqual(
      ['elf-run', 'cropped-out', 'santa-badge', 'toy-debug-port'].map(
        (slug) => workerBySlug(slug).title,
      ),
    );
    expect(titlesIn('Validating')).toEqual([workerBySlug('reindeer-tracker').title]);
    expect(titlesIn('Ready')).toEqual([workerBySlug('christmas-bauble').title]);

    const toy = workerCard('toy-debug-port');
    expect(toy.getAttribute('href')).toBe(`/sessions/${workerBySlug('toy-debug-port').summary.id}`);
    expect(textOf(toy, 'aria-describedby')).toContain('Needs your input');
    expect(textOf(toy, 'aria-describedby')).toContain('Branch uart-capture');
    expect(cardBody(toy).querySelector('[title="ao/uart-capture/root"]')).not.toBeNull();
    // The pull request number opens it in the session's center pane.
    const starTrails = workerBySlug('star-trails').summary.id;
    expect(
      cardBody(workerCard('star-trails'))
        .querySelector('a:not([data-board-card])')
        ?.getAttribute('href'),
    ).toBe(`/sessions/${starTrails}/pull/96`);
    expect(textOf(workerCard('star-trails'), 'aria-describedby')).toContain(
      'Open pull request #96',
    );
    // The pull request's state, by shape and colour, as everywhere else.
    const prIcon = cardBody(workerCard('star-trails')).querySelector(
      'a:not([data-board-card]) svg[data-icon]',
    );
    expect(prIcon?.getAttribute('data-icon')).toBe('pull-request');
    expect(prIcon?.getAttribute('class')).toContain('text-green');
    expect(textOf(workerCard('elf-run'), 'aria-describedby')).toContain('Claude Code');
    // One "+ Task": the projects feature's top-bar action for project pages.
    await waitFor(() =>
      document.querySelector<HTMLButtonElement>('header button[aria-label="New task"]:enabled'),
    );
    expect(document.querySelectorAll('header button[aria-label="New task"]')).toHaveLength(1);
  });

  it('labels and colours every card state of the protocol', async () => {
    await renderApp({ route: boardPath(statesProject.id) });
    await waitFor(() => cards().length === stateWorkers.length);
    for (const fixture of stateWorkers) {
      const card = cardOf(fixture.summary.id)!;
      const shown = boardStatePresentation(fixture.expected);
      const label = document.getElementById(card.getAttribute('aria-describedby')!.split(' ')[0]!)!;
      expect(label.textContent).toBe(BOARD_STATE_INFO[fixture.expected].label);
      expect(label.classList.contains(TONE_TEXT_CLASS[shown.hue])).toBe(true);
      expect(cardBody(card).querySelector('svg.spin') !== null).toBe(
        BOARD_STATE_INFO[fixture.expected].inProgress,
      );
    }
  });

  it('cuts long titles at two lines and long branches at one', async () => {
    await renderApp({ route: boardPath(statesProject.id) });
    await waitFor(() => cards().length > 0);
    const long = cards().find((card) => cardName(card) === LONG_TITLE)!;
    const title = document.getElementById(long.getAttribute('aria-labelledby')!)!;
    expect(title.classList.contains('line-clamp-2')).toBe(true);
    const branch = cardBody(long).querySelector<HTMLElement>('.mono')!;
    expect(branch.classList.contains('clip')).toBe(true);
    expect(branch.getAttribute('title')).toMatch(/^ao\/reverse-hard-.+\/root$/);
  });

  it('filters the cards as the user types, keeping the four columns', async () => {
    await renderBoard();
    typeInto(searchInput(), 'iot');
    await settle();
    expect(columnNames()).toEqual([
      'Building, 2 of 4 sessions match',
      'Validating, 1 of 1 session match',
      'In review, 1 of 3 sessions match',
      'Ready, 0 of 1 session match',
    ]);
    expect(cards()).toHaveLength(4);
    expect(column('Building').textContent).toContain('2 of 4');
    expect(column('Ready').lastElementChild?.childElementCount).toBe(0);
    expect(statusText()).toContain('4 of 9 sessions match');

    click(button('Clear search'));
    await settle();
    expect(searchInput().value).toBe('');
    expect(focused()).toBe(searchInput());
    expect(cards()).toHaveLength(9);

    typeInto(searchInput(), '#96');
    await settle();
    expect(cards().map(cardName)).toEqual([workerBySlug('star-trails').title]);
    typeInto(searchInput(), 'uart');
    await settle();
    expect(cards().map(cardName)).toEqual([workerBySlug('toy-debug-port').title]);

    const escape = press(searchInput(), 'Escape');
    await settle();
    expect(escape.defaultPrevented).toBe(true);
    expect(searchInput().value).toBe('');
    expect(cards()).toHaveLength(9);
  });

  it('focuses the search field with /, except while typing', async () => {
    await renderBoard();
    const slash = press(document.body, '/');
    expect(slash.defaultPrevented).toBe(true);
    expect(focused()).toBe(searchInput());
    expect(press(searchInput(), '/').defaultPrevented).toBe(false);
    expect(searchInput().getAttribute('aria-keyshortcuts')).toBe('/');
  });

  it('moves a card to its new column live, and announces it', async () => {
    const { projectStreams } = await renderBoard();
    const building = column('Building');
    const elfRun = workerCard('elf-run');
    await pushSession(projectStream(projectStreams, project.id), approvedStarTrails());

    expect(columnNames()).toEqual([
      'Building, 4 sessions',
      'Validating, 1 session',
      'In review, 2 sessions',
      'Ready, 2 sessions',
    ]);
    expect(titlesIn('Ready')).toEqual([
      workerBySlug('star-trails').title,
      workerBySlug('christmas-bauble').title,
    ]);
    expect(statusText()).toContain(`“${workerBySlug('star-trails').title}” moved to Ready.`);
    // The columns and the other cards stay the same elements: no reload, scroll kept.
    expect(column('Building')).toBe(building);
    expect(workerCard('elf-run')).toBe(elfRun);
  });

  it('updates a card in place when only its state changes', async () => {
    const { projectStreams } = await renderBoard();
    const elfRun = workerCard('elf-run');
    const idle: SessionSummary = { ...workerBySlug('elf-run').summary, activity: 'idle' };
    await pushSession(projectStream(projectStreams, project.id), idle);
    expect(workerCard('elf-run')).toBe(elfRun);
    expect(textOf(elfRun, 'aria-describedby')).toContain('Idle');
    expect(elfRun.querySelector('svg.spin')).toBeNull();
    expect(statusText()).not.toContain('moved');
  });

  it('keeps focus on a card that changes column', async () => {
    const { projectStreams } = await renderBoard();
    workerCard('star-trails').focus();
    await pushSession(projectStream(projectStreams, project.id), approvedStarTrails());
    const moved = workerCard('star-trails');
    expect(column('Ready').contains(moved)).toBe(true);
    expect(focused()).toBe(moved);
  });

  it('moves between cards with the arrow keys', async () => {
    await renderBoard();
    const keys: [string, string][] = [
      ['ArrowDown', 'cropped-out'],
      ['ArrowRight', 'reindeer-tracker'],
      ['ArrowRight', 'star-trails'],
      ['ArrowDown', 'speed-trap'],
      ['End', 'sleigh-bus'],
      ['Home', 'star-trails'],
      ['ArrowRight', 'christmas-bauble'],
      ['ArrowLeft', 'star-trails'],
      ['ArrowLeft', 'reindeer-tracker'],
      ['ArrowLeft', 'elf-run'],
    ];
    workerCard('elf-run').focus();
    for (const [key, slug] of keys) {
      const event = press(focused()!, key);
      expect(event.defaultPrevented).toBe(true);
      expect(focused()).toBe(workerCard(slug));
    }
    // At an edge the key does nothing (the column may scroll instead).
    expect(press(focused()!, 'ArrowLeft').defaultPrevented).toBe(false);
    expect(press(focused()!, 'ArrowUp').defaultPrevented).toBe(false);
    expect(focused()).toBe(workerCard('elf-run'));
  });

  it('leaves new project columns empty and starts tasks from the top bar', async () => {
    await renderApp({ route: boardPath(emptyProject.id) });
    await waitFor(() => columnNames().includes('Building, 0 sessions'));
    expect(columnNames()).toEqual([
      'Building, 0 sessions',
      'Validating, 0 sessions',
      'In review, 0 sessions',
      'Ready, 0 sessions',
    ]);
    for (const stage of ['Building', 'Validating', 'In review', 'Ready']) {
      expect(column(stage).lastElementChild?.childElementCount).toBe(0);
    }
    const newTask = await waitFor(() =>
      document.querySelector<HTMLButtonElement>('header button[aria-label="New task"]:enabled'),
    );
    click(newTask);
    // The project's "+ Task" dialog, for this project.
    const dialog = await waitFor(() =>
      document.querySelector('[role="dialog"][aria-modal="true"]'),
    );
    await waitFor(() => dialog.textContent.includes(emptyProject.name));
  });

  it('tells a project that does not exist', async () => {
    const { requests } = await renderApp({ route: boardPath(fixtureId(5, 99)) });
    await waitFor(() => hasText('This project does not exist'));
    expect(requests.some((request) => request.path === `/api/projects/${fixtureId(5, 99)}`)).toBe(
      true,
    );
    expect(document.querySelector('input[aria-label="Search through board"]')).toBeNull();
  });

  it('has no board for the sessions outside a project', async () => {
    await renderApp({ route: boardPath('none') });
    await waitFor(() => hasText('Sessions outside a project have no board'));
  });

  it('builds the board from the polled sessions while the stream cannot connect', async () => {
    await renderApp({ route: boardPath(project.id), projectStreams: {} });
    await waitFor(() => cards().length === 9);
    expect(columnNames()).toEqual([
      'Building, 4 sessions',
      'Validating, 1 session',
      'In review, 3 sessions',
      'Ready, 1 session',
    ]);
    expect(statusText()).toContain('Reconnecting…');
  });

  it('drops a card archived from the sidebar while the stream is down', async () => {
    await renderApp({ route: boardPath(project.id), projectStreams: {} });
    await waitFor(() => cards().length === 9);
    const toy = workerBySlug('toy-debug-port');
    click(await waitFor(() => named<HTMLButtonElement>('nav button', `Archive ${toy.title}`)));
    await waitFor(() => cardOf(toy.summary.id) === null);
    expect(columnNames()[0]).toBe('Building, 3 sessions');
    expect(cards()).toHaveLength(8);
  });

  it('offers to restore an archived project from its board', async () => {
    const archived = { ...projectRecord(), archivedAt: FIXTURE_NOW };
    const respond = (request: MockRequest): MockResponse | undefined =>
      request.method === 'GET' && request.pathname === `/api/projects/${project.id}`
        ? { status: 200, contentType: 'application/json', body: JSON.stringify(archived) }
        : undefined;
    const { requests } = await renderApp({
      route: boardPath(project.id),
      projectStreams: {
        ...fixtureProjectStreams(),
        [project.id]: { ...projectSnapshot(project.id)!, project: archived },
      },
      respond,
    });
    await waitFor(() => hasText('This project is archived'));
    expect(cards()).toHaveLength(9);
    const building = column('Building');
    click(button('Restore project'));
    await waitFor(() => !hasText('This project is archived'));
    // The banner comes and goes without remounting the columns (their scroll stays).
    expect(column('Building')).toBe(building);
    expect(requests.find((request) => request.method === 'PATCH')).toEqual({
      method: 'PATCH',
      path: `/api/projects/${project.id}`,
      body: { archived: false },
    });
  });

  it('says when the board cannot be loaded', async () => {
    const respond = (request: MockRequest): MockResponse | undefined =>
      request.pathname === '/api/sessions' && request.searchParams.get('projectId') === project.id
        ? {
            status: 500,
            contentType: 'application/json',
            body: JSON.stringify({
              statusCode: 500,
              error: 'Internal Server Error',
              message: 'Boom',
            }),
          }
        : undefined;
    await renderApp({ route: boardPath(project.id), projectStreams: {}, respond });
    await waitFor(() => hasText('The board could not be loaded'));
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('Boom');
  });

  it('marks the columns as loading before the first snapshot', () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <BoardColumn
          stage="building"
          cards={null}
          total={0}
          searching={false}
          project={null}
          divided={false}
        />
      </QueryClientProvider>,
    );
    expect(columnNames()).toEqual(['Building, loading']);
    expect(document.querySelectorAll('[aria-hidden] > .rounded-card')).toHaveLength(2);
  });
});

describe('board page on phones', () => {
  /** The stage tabs. */
  function tabs(): HTMLButtonElement[] {
    return Array.from(document.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
  }

  /** The selected tab. */
  function selectedTab(): HTMLButtonElement {
    return tabs().find((tab) => tab.getAttribute('aria-selected') === 'true')!;
  }

  it('picks the stage with tabs, as V2MobileBoard.html', async () => {
    await renderBoard({ mobile: true });
    expect(document.querySelector('[role="tablist"]')?.getAttribute('aria-label')).toBe('Stages');
    expect(tabs().map((tab) => tab.getAttribute('aria-label'))).toEqual([
      'Building, 4 sessions',
      'Validating, 1 session',
      'In review, 3 sessions',
      'Ready, 1 session',
    ]);
    expect(selectedTab().textContent).toContain('Building');
    expect(tabs().map((tab) => tab.tabIndex)).toEqual([0, -1, -1, -1]);
    expect(cards()).toHaveLength(4);
    expect(document.querySelector('h1')?.textContent).toContain('cctf-2');
    expect(document.querySelector('input[aria-label="Search through board"]')).toBeNull();

    click(tabs()[2]!);
    expect(cards().map(cardName)).toEqual(
      ['star-trails', 'speed-trap', 'sleigh-bus'].map((slug) => workerBySlug(slug).title),
    );
    const panel = document.querySelector('[role="tabpanel"]')!;
    expect(panel.getAttribute('aria-labelledby')).toBe(selectedTab().id);

    press(selectedTab(), 'ArrowRight');
    expect(selectedTab().textContent).toContain('Ready');
    expect(focused()).toBe(selectedTab());
    press(selectedTab(), 'ArrowRight');
    expect(selectedTab().textContent).toContain('Building');
    press(selectedTab(), 'End');
    expect(selectedTab().textContent).toContain('Ready');
    press(selectedTab(), 'Home');
    expect(selectedTab().textContent).toContain('Building');
  });

  it('switches projects directly from the phone board header', async () => {
    const { router } = await renderApp({
      route: boardPath(project.id),
      mobile: true,
      respond: ({ pathname }) =>
        pathname === '/api/projects' ? json(200, [projectRecord(), emptyProject]) : undefined,
    });
    const trigger = document.querySelector<HTMLButtonElement>('header [aria-haspopup="menu"]');
    expect(trigger?.getAttribute('aria-label')).toBe('Switch project: cctf-2');
    click(trigger!);
    const item = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')).find(
      (element) => element.textContent.includes(emptyProject.name),
    );
    click(item!);
    await waitFor(() => router.state.location.pathname === boardPath(emptyProject.id));
  });

  it('gives focus to the selected tab when a focused card leaves its stage', async () => {
    const { projectStreams } = await renderBoard({ mobile: true });
    click(tabs()[2]!);
    workerCard('star-trails').focus();
    await pushSession(projectStream(projectStreams, project.id), approvedStarTrails());
    expect(cardOf(workerBySlug('star-trails').summary.id)).toBeNull();
    expect(selectedTab().textContent).toContain('In review');
    expect(focused()).toBe(selectedTab());
  });

  it('moves between the cards of a stage with Up and Down', async () => {
    await renderBoard({ mobile: true });
    workerCard('elf-run').focus();
    press(focused()!, 'ArrowDown');
    expect(focused()).toBe(workerCard('cropped-out'));
    press(focused()!, 'ArrowUp');
    expect(focused()).toBe(workerCard('elf-run'));
  });
});
