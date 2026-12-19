// @vitest-environment jsdom
import type { SessionDetail, SessionEvent } from '@app/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { hasText, named, renderApp, settle, typeInto, waitFor } from '../../../../../test/app';
import { cleanup, click, focused, press } from '../../../../../test/dom';
import { makeEvent } from '../../../../../test/fixtures';
import {
  BINARY_FILE,
  mockApiResponse,
  TRUNCATED_FILE,
  sessionDetail,
  sessionEvents,
  workerBySlug,
  workspaceError,
  type MockRequest,
  type MockResponse,
} from '../../../../../test/fixtures/v2';
import { json } from '../../../../../test/fixtures/v2/responses';
import { EXPANDED_STORAGE_KEY, resetFilesViews } from './files-view';

afterEach(() => {
  cleanup();
  localStorage.clear();
  resetFilesViews();
  vi.unstubAllGlobals();
});

/**
 * Route of a fixture session.
 *
 * @param slug - Fixture slug.
 * @returns The path.
 */
function routeOf(slug: string): string {
  return `/sessions/${workerBySlug(slug).summary.id}`;
}

/**
 * Opens the side panel on the Files tab at the next load, with some folders expanded.
 *
 * @param slug - Session whose folders are expanded.
 * @param expanded - Expanded folder paths.
 */
function openFilesPanel(slug = 'sleigh-bus', expanded: string[] = []): void {
  localStorage.setItem('shell.sidePanelTab', '"files"');
  localStorage.setItem('shell.sidePanelOpen', 'true');
  if (expanded.length > 0) {
    const id = workerBySlug(slug).summary.id;
    localStorage.setItem(
      EXPANDED_STORAGE_KEY,
      JSON.stringify({ [id]: { paths: expanded, at: 1 } }),
    );
  }
}

/**
 * Records the workspace requests (`tree`, `tree?path=challenges`, `git`, `file?path=...`)
 * and lets a test answer some of them.
 *
 * @param answer - Answers a workspace request, or undefined for the fixtures' answer.
 * @returns The record and the `respond` option of `renderApp`.
 */
function workspaceRequests(answer?: (call: string) => MockResponse | undefined): {
  calls: string[];
  respond: (request: MockRequest) => MockResponse | undefined;
} {
  const calls: string[] = [];
  return {
    calls,
    respond: (request) => {
      const [, route] = request.pathname.split('/workspace/');
      if (route === undefined) return undefined;
      const query = request.searchParams.toString();
      const call = query === '' ? route : `${route}?${decodeURIComponent(query)}`;
      calls.push(call);
      return answer?.(call);
    },
  };
}

/**
 * Counts the recorded calls equal to `call`.
 *
 * @param calls - Recorded calls.
 * @param call - Call to count.
 * @returns How many.
 */
function count(calls: readonly string[], call: string): number {
  return calls.filter((candidate) => candidate === call).length;
}

/**
 * Every tree row.
 *
 * @returns The rows, in order.
 */
function rows(): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>('[role="treeitem"]'));
}

/**
 * Accessible names of the tree rows.
 *
 * @returns The names, in order.
 */
function rowNames(): string[] {
  return rows().map((row) => row.getAttribute('aria-label') ?? row.textContent.trim());
}

/**
 * The tree row with an accessible name.
 *
 * @param name - Name ("README.md, modified").
 * @returns The row, or undefined.
 */
function row(name: string): HTMLElement | undefined {
  return rows().find((candidate) => candidate.getAttribute('aria-label') === name);
}

/**
 * The filter field (in the top bar, or in the sheet).
 *
 * @returns The input.
 */
function filterField(): HTMLInputElement {
  return document.querySelector<HTMLInputElement>('input[aria-label="Filter files"]')!;
}

describe('Files tab', () => {
  it('shows the workspace tree with git marks, the changed-files badge and the footer', async () => {
    openFilesPanel();
    await renderApp({ route: routeOf('sleigh-bus') });
    await waitFor(() => row('challenges'));

    const aside = document.querySelector('aside')!;
    expect(aside.getAttribute('aria-label')).toBe('Files');
    expect(rowNames()).toEqual([
      '.claude',
      '.github',
      '.venv, ignored',
      'challenges',
      'infra',
      'tools',
      '.gitattributes',
      '.gitignore',
      '.sops.yaml',
      'CLAUDE.md',
      'CONTRIBUTING.md',
      'README.md, modified',
      'RULES.md',
      'SCORING.md',
      'game.toml',
    ]);
    expect(row('challenges')?.getAttribute('aria-expanded')).toBe('false');
    expect(row('README.md, modified')?.getAttribute('aria-level')).toBe('1');
    expect(rows().filter((candidate) => candidate.tabIndex === 0)).toHaveLength(1);

    // The folder switch carries the count of changed files; the filter sits in the top bar.
    const files = await waitFor(() =>
      named<HTMLButtonElement>('header button', 'Files, 2 changed'),
    );
    expect(files.getAttribute('aria-pressed')).toBe('true');
    expect(document.querySelector('header input[aria-label="Filter files"]')).not.toBeNull();

    const footer = aside.querySelector('footer')!;
    expect(hasText('ao/challenge-ideas/root', footer)).toBe(true);
    expect(hasText('1 modified', footer)).toBe(true);
    expect(hasText('1 new', footer)).toBe(true);
  });

  it('loads folders when they open and remembers them for the session', async () => {
    openFilesPanel();
    const record = workspaceRequests();
    await renderApp({ route: routeOf('sleigh-bus'), respond: record.respond });
    await waitFor(() => row('challenges'));
    expect(record.calls.filter((call) => call.startsWith('tree'))).toEqual(['tree']);

    click(row('challenges')!);
    await waitFor(() => row('IDEAS.md, new'));
    expect(count(record.calls, 'tree?path=challenges')).toBe(1);
    expect(row('challenges')?.getAttribute('aria-expanded')).toBe('true');
    expect(row('forensics_medium_christmas-bauble_qr')?.getAttribute('aria-level')).toBe('2');
    const stored = JSON.parse(localStorage.getItem(EXPANDED_STORAGE_KEY)!) as Record<
      string,
      { paths: string[] }
    >;
    expect(stored[workerBySlug('sleigh-bus').summary.id]?.paths).toEqual(['challenges']);

    // Collapsing hides the children without asking again; reopening uses the cache.
    click(row('challenges')!);
    expect(row('IDEAS.md, new')).toBeUndefined();
    click(row('challenges')!);
    expect(row('IDEAS.md, new')).toBeDefined();
    expect(count(record.calls, 'tree?path=challenges')).toBe(1);

    // A new page for the same session opens the remembered folders.
    cleanup();
    resetFilesViews();
    const again = workspaceRequests();
    await renderApp({ route: routeOf('sleigh-bus'), respond: again.respond });
    await waitFor(() => row('IDEAS.md, new'));
    expect(count(again.calls, 'tree?path=challenges')).toBe(1);
  });

  it('moves through the tree with the keyboard and opens a file in the center pane', async () => {
    openFilesPanel();
    const { router } = await renderApp({ route: routeOf('sleigh-bus') });
    await waitFor(() => row('challenges'));

    rows()[0]!.focus();
    press(focused()!, 'ArrowDown');
    expect(focused()).toBe(row('.github'));
    press(focused()!, 'End');
    expect(focused()).toBe(row('game.toml'));
    press(focused()!, 'Home');
    expect(focused()).toBe(row('.claude'));
    expect(row('.claude')?.tabIndex).toBe(0);
    expect(row('game.toml')?.tabIndex).toBe(-1);

    // Type-ahead, then open, enter and leave a folder.
    press(focused()!, 'c');
    expect(focused()).toBe(row('challenges'));
    press(focused()!, 'ArrowRight');
    await waitFor(() => row('IDEAS.md, new'));
    expect(row('challenges')?.getAttribute('aria-expanded')).toBe('true');
    press(focused()!, 'ArrowRight');
    expect(focused()).toBe(row('forensics_medium_christmas-bauble_qr'));
    press(focused()!, 'ArrowLeft');
    expect(focused()).toBe(row('challenges'));
    press(focused()!, 'ArrowLeft');
    expect(row('challenges')?.getAttribute('aria-expanded')).toBe('false');
    expect(row('IDEAS.md, new')).toBeUndefined();

    await new Promise((resolve) => setTimeout(resolve, 650));
    press(focused()!, 'r');
    expect(focused()).toBe(row('README.md, modified'));
    press(focused()!, 'Enter');
    // The file opens in the center pane, at its own URL; the tree stays.
    await waitFor(() => hasText('Les challenges du CTF de Noël 2026'));
    expect(router.state.location.pathname).toBe(`${routeOf('sleigh-bus')}/files/README.md`);
    expect(document.querySelector('section[aria-label="File README.md"] h2')?.textContent).toBe(
      'README.md',
    );
    expect(row('README.md, modified')?.getAttribute('aria-selected')).toBe('true');

    // Escape leaves the document for the conversation.
    press(document.activeElement!, 'Escape');
    await waitFor(() => router.state.location.pathname === routeOf('sleigh-bus'));
    expect(hasText('Les challenges du CTF de Noël 2026')).toBe(false);
  });

  it('filters the loaded entries by name and path as you type', async () => {
    openFilesPanel('sleigh-bus', ['challenges']);
    await renderApp({ route: routeOf('sleigh-bus') });
    await waitFor(() => row('IDEAS.md, new'));

    typeInto(filterField(), 'ideas');
    expect(rowNames()).toEqual(['challenges', 'IDEAS.md, new']);
    expect(document.querySelector('aside [role="status"]')?.textContent).toBe('1 matching entry');

    typeInto(filterField(), 'challenges/osint');
    expect(rowNames()).toEqual(['challenges', 'osint_multi_speed-trap_qr']);

    typeInto(filterField(), 'zzz');
    expect(rows()).toEqual([]);
    expect(hasText('No loaded file or folder matches “zzz”.')).toBe(true);

    // Escape clears the filter; ArrowDown moves into the tree.
    press(filterField(), 'Escape');
    expect(filterField().value).toBe('');
    expect(rowNames()).toContain('README.md, modified');
    press(filterField(), 'ArrowDown');
    expect(focused()).toBe(rows()[0]);
  });

  it.each([false, true])('opens a chat file chip at its line (mobile: %s)', async (mobile) => {
    localStorage.setItem('shell.sidePanelOpen', 'false');
    const fixture = workerBySlug('sleigh-bus');
    const base = sessionDetail(fixture);
    const history = sessionEvents(fixture);
    const next = history.at(-1)!.seq + 1;
    const path = 'apps/web/src/example.ts';
    const reference = `${path}:2`;
    const content = '// Example\nexport const answer = 42;\n';
    const record = workspaceRequests((call) =>
      call === `file?path=${path}`
        ? json(200, {
            path,
            kind: 'text',
            content,
            size: content.length,
            truncated: false,
            git: 'clean',
          })
        : undefined,
    );
    await renderApp({
      route: routeOf('sleigh-bus'),
      mobile,
      respond: record.respond,
      streams: {
        [base.id]: {
          status: { ...base, lastSeq: next + 1 },
          events: [
            ...history,
            makeEvent(next, 'turn.started', { turnId: 'file-chip-turn' }),
            makeEvent(next + 1, 'assistant.delta', {
              turnId: 'file-chip-turn',
              messageId: 'file-chip',
              text: 'Open `' + reference + '`.',
            }),
          ],
        },
      },
    });

    click(await waitFor(() => named<HTMLButtonElement>('main button', reference)));
    const region = await waitFor(() => named('[role="region"]', 'Content of example.ts, line 2'));
    expect(record.calls).toContain(`file?path=${path}`);
    expect(region.querySelector('code')?.textContent).toBe(content);
    const keyword = await waitFor(() => region.querySelector('code .token.keyword'));
    expect(keyword.textContent).toBe('export');
  });

  it('previews text with line numbers, cut files with their size, binary files without bytes', async () => {
    openFilesPanel('sleigh-bus', [
      'challenges',
      'challenges/iot_multi_reindeer-tracker_qr',
      'challenges/iot_multi_reindeer-tracker_qr/broker',
      'challenges/forensics_medium_christmas-bauble_qr',
      'challenges/forensics_medium_christmas-bauble_qr/files',
    ]);
    await renderApp({ route: routeOf('sleigh-bus') });
    await waitFor(() => row('bauble.png'));

    click(row('README.md, modified')!);
    // Markdown opens rendered; its source has the line numbers.
    click(await waitFor(() => named<HTMLButtonElement>('section button', 'Source')));
    const content = await waitFor(() =>
      document.querySelector('[role="region"][aria-label="Content of README.md"]'),
    );
    expect(content.querySelector('code')?.textContent.startsWith('# cctf-2\n')).toBe(true);
    const numbers = content.querySelector('pre[aria-hidden="true"]')!.textContent.split('\n');
    expect(numbers).toHaveLength(15);
    expect(numbers.at(-1)).toBe('15');
    expect(hasText('Showing the first')).toBe(false);

    // The tree stays beside the open file: the next one opens in its place.
    click(row('capture.log')!);
    await waitFor(() => hasText('Showing the first'));
    const notice = Array.from(document.querySelectorAll('section p')).find((p) =>
      p.textContent.includes('Showing the first'),
    )!;
    expect(notice.textContent).toMatch(/Showing the first \d+ KB of 2\.3 MB\./);
    expect(hasText(TRUNCATED_FILE.split('/').slice(0, -1).join('/'))).toBe(true);

    click(row('bauble.png')!);
    await waitFor(() => hasText('Binary file'));
    expect(hasText('PNG image · 1.8 MB')).toBe(true);
    expect(document.querySelector('[role="region"][aria-label^="Content of"]')).toBeNull();
    expect(document.querySelector('section[aria-label^="File "] code')).toBeNull();
    expect(BINARY_FILE.endsWith('bauble.png')).toBe(true);
  });

  it('says why the workspace cannot be read, with a retry when it can help', async () => {
    openFilesPanel();
    let runnerBack = false;
    const record = workspaceRequests((call) =>
      call === 'tree' && !runnerBack ? workspaceError('runner_unavailable') : undefined,
    );
    await renderApp({ route: routeOf('sleigh-bus'), respond: record.respond });
    const alert = await waitFor(() => document.querySelector('aside [role="alert"]'));
    expect(hasText('No runner connected', alert)).toBe(true);
    expect(hasText('Files appear when it reconnects.', alert)).toBe(true);
    runnerBack = true;
    click(named<HTMLButtonElement>('aside button', 'Retry')!);
    await waitFor(() => row('challenges'));

    cleanup();
    resetFilesViews();
    await renderApp({
      route: routeOf('sleigh-bus'),
      respond: workspaceRequests(() => workspaceError('unsupported')).respond,
    });
    await waitFor(() => hasText('Files are not available'));
    expect(named('aside button', 'Retry')).toBeNull();
    // No summary, no badge.
    expect(named('header button', 'Files')).not.toBeNull();

    cleanup();
    resetFilesViews();
    openFilesPanel('santa-badge');
    await renderApp({ route: routeOf('santa-badge') });
    await waitFor(() => hasText('The runner did not answer'));
    expect(named('aside button', 'Retry')).not.toBeNull();
    expect(hasText('Git state unavailable', document.querySelector('aside footer')!)).toBe(true);
  });

  it('shows a folder error in the tree and a missing file in the preview', async () => {
    openFilesPanel('sleigh-bus', ['challenges']);
    let fixed = false;
    const record = workspaceRequests((call) => {
      if (call === 'tree?path=challenges' && !fixed) return workspaceError('internal');
      if (call === 'file?path=README.md') return workspaceError('not_found');
      return undefined;
    });
    await renderApp({ route: routeOf('sleigh-bus'), respond: record.respond });
    const failed = await waitFor(() =>
      rows().find((candidate) =>
        candidate.getAttribute('aria-label')?.startsWith('Could not load this folder'),
      ),
    );
    expect(failed.getAttribute('aria-label')).toContain('Workspace request could not be completed');
    expect(failed.getAttribute('aria-label')).toContain('Press Enter to retry.');
    fixed = true;
    failed.focus();
    press(failed, 'Enter');
    await waitFor(() => row('IDEAS.md, new'));

    click(row('README.md, modified')!);
    await waitFor(() => hasText('File not found'));
    expect(hasText('This file no longer exists.')).toBe(true);
  });

  it('does not ask the runner of a session that has ended', async () => {
    openFilesPanel('elf-run');
    const fixture = workerBySlug('elf-run');
    const base = sessionDetail(fixture);
    const detail: SessionDetail = {
      ...base,
      status: 'stopped',
      activity: 'stopped',
      lastSeq: 11,
      sandbox:
        base.sandbox === null
          ? null
          : { ...base.sandbox, status: 'stopped', runnerConnected: false },
    };
    const events: SessionEvent[] = [
      ...sessionEvents(fixture),
      makeEvent(11, 'session.stopped', { reason: 'user' }),
    ];
    const record = workspaceRequests();
    await renderApp({
      route: routeOf('elf-run'),
      streams: { [detail.id]: { status: detail, events } },
      respond: (request) =>
        request.pathname === `/api/sessions/${detail.id}`
          ? { status: 200, contentType: 'application/json', body: JSON.stringify(detail) }
          : record.respond(request),
    });
    await waitFor(() => hasText('Session ended'));
    expect(hasText('the workspace can no longer be read')).toBe(true);
    await settle();
    expect(record.calls).toEqual([]);
    expect(named('header button', 'Files')).not.toBeNull();
  });

  it('shows an empty workspace outside a repository', async () => {
    openFilesPanel('challenge-list');
    await renderApp({ route: routeOf('challenge-list') });
    await waitFor(() => hasText('No files yet'));
    expect(hasText('Not a git repository', document.querySelector('aside footer')!)).toBe(true);
  });

  it('refreshes when a turn completes or files change, not for replayed history', async () => {
    // star-trails' history has a completed turn: replaying it must not refresh.
    openFilesPanel('star-trails');
    const record = workspaceRequests();
    const { streams } = await renderApp({ route: routeOf('star-trails'), respond: record.respond });
    await waitFor(() => row('challenges'));
    await settle();
    expect(count(record.calls, 'tree')).toBe(1);
    expect(count(record.calls, 'git')).toBe(1);

    const lastSeq = workerBySlug('star-trails').summary.lastSeq;
    const stream = streams.at(-1)!;
    stream.emit(makeEvent(lastSeq + 1, 'turn.started', { turnId: 't-9' }));
    await settle();
    expect(count(record.calls, 'tree')).toBe(1);

    stream.emit(
      makeEvent(lastSeq + 2, 'files.changed', {
        turnId: 't-9',
        files: [
          {
            path: 'challenges/IDEAS.md',
            change: 'modified',
            previousPath: null,
            added: 2,
            removed: 0,
          },
        ],
        totalFiles: 1,
        linesAdded: 2,
        linesRemoved: 0,
      }),
    );
    await waitFor(() => count(record.calls, 'tree') === 2 && count(record.calls, 'git') === 2);

    stream.emit(
      makeEvent(lastSeq + 3, 'turn.completed', { turnId: 't-9', stopReason: 'end_turn' }),
    );
    await waitFor(() => count(record.calls, 'tree') === 3);
    await settle();
    // The badge and the footer share one summary request per refresh.
    expect(count(record.calls, 'git')).toBe(3);

    click(named<HTMLButtonElement>('header button', 'Refresh files')!);
    await waitFor(() => count(record.calls, 'tree') === 4);
  });

  it('reads the workspace again when a turn completes while a read is in flight', async () => {
    openFilesPanel('star-trails');
    // The turn adds NOTES.md. A root listing read before that answers without it.
    let turnDone = false;
    let holdNext = false;
    let release: (() => void) | undefined;
    let rootReads = 0;
    const { streams } = await renderApp({
      route: routeOf('star-trails'),
      respond: (request) => {
        if (!request.pathname.endsWith('/workspace/tree') || request.searchParams.has('path')) {
          return undefined;
        }
        rootReads += 1;
        const answer = mockApiResponse(request, { authenticated: true });
        if (turnDone) {
          const listing = JSON.parse(answer.body) as { entries: unknown[] };
          listing.entries.push({ name: 'NOTES.md', type: 'file', size: 12, git: 'new' });
          answer.body = JSON.stringify(listing);
        }
        if (!holdNext) return answer;
        holdNext = false;
        return new Promise<MockResponse>((resolve) => {
          release = () => {
            resolve(answer);
          };
        });
      },
    });
    await waitFor(() => row('challenges'));
    await settle();
    expect(rootReads).toBe(1);

    const lastSeq = workerBySlug('star-trails').summary.lastSeq;
    const stream = streams.at(-1)!;
    holdNext = true;
    stream.emit(
      makeEvent(lastSeq + 1, 'files.changed', {
        turnId: 't-9',
        files: [
          { path: 'README.md', change: 'modified', previousPath: null, added: 1, removed: 0 },
        ],
        totalFiles: 1,
        linesAdded: 1,
        linesRemoved: 0,
      }),
    );
    // That read has listed the root when the turn changes it, and is still on its way.
    await waitFor(() => rootReads === 2 && release !== undefined);
    turnDone = true;
    stream.emit(
      makeEvent(lastSeq + 2, 'turn.completed', { turnId: 't-9', stopReason: 'end_turn' }),
    );
    await settle();
    release?.();

    await waitFor(() => row('NOTES.md, new'));
    expect(rootReads).toBe(3);
  });

  it('reads the workspace again when the runner connects again', async () => {
    openFilesPanel('star-trails');
    const fixture = workerBySlug('star-trails');
    const base = sessionDetail(fixture);
    const withRunner = (runnerConnected: boolean): SessionDetail => ({
      ...base,
      sandbox: base.sandbox === null ? null : { ...base.sandbox, runnerConnected },
    });
    let connected = false;
    const record = workspaceRequests(() =>
      connected ? undefined : workspaceError('runner_unavailable'),
    );
    const { streams } = await renderApp({
      route: routeOf('star-trails'),
      streams: { [base.id]: { status: withRunner(false), events: sessionEvents(fixture) } },
      respond: (request) =>
        request.pathname === `/api/sessions/${base.id}`
          ? {
              status: 200,
              contentType: 'application/json',
              body: JSON.stringify(withRunner(false)),
            }
          : record.respond(request),
    });
    await waitFor(() => hasText('No runner connected'));
    await settle();
    expect(count(record.calls, 'tree')).toBe(1);

    connected = true;
    streams.at(-1)!.send('status', withRunner(true));
    await waitFor(() => row('challenges'));
    expect(count(record.calls, 'tree')).toBe(2);
    await waitFor(() => named('header button', 'Files, 2 changed'));
  });

  it('shows that the open file is gone when a refresh finds it missing', async () => {
    openFilesPanel();
    let deleted = false;
    const record = workspaceRequests((call) =>
      deleted && call === 'file?path=README.md' ? workspaceError('not_found') : undefined,
    );
    await renderApp({ route: routeOf('sleigh-bus'), respond: record.respond });
    await waitFor(() => row('README.md, modified'));
    click(row('README.md, modified')!);
    await waitFor(() => hasText('Les challenges du CTF de Noël 2026'));

    // The agent deletes it; the user refreshes.
    deleted = true;
    click(named<HTMLButtonElement>('header button', 'Refresh files')!);
    await waitFor(() => count(record.calls, 'file?path=README.md') === 2);
    await waitFor(() => hasText('File not found'));
    expect(hasText('Les challenges du CTF de Noël 2026')).toBe(false);
    expect(document.querySelector('aside [role="region"]')).toBeNull();
  });

  it('sees the changes of a turn that completed while the phone sheet was closed', async () => {
    let turnDone = false;
    const { streams } = await renderApp({
      route: routeOf('star-trails'),
      mobile: true,
      respond: (request) => {
        if (!request.pathname.endsWith('/workspace/tree') || request.searchParams.has('path')) {
          return undefined;
        }
        const answer = mockApiResponse(request, { authenticated: true });
        if (!turnDone) return answer;
        const listing = JSON.parse(answer.body) as { entries: unknown[] };
        listing.entries.push({ name: 'NOTES.md', type: 'file', size: 12, git: 'new' });
        return { ...answer, body: JSON.stringify(listing) };
      },
    });
    const openFiles = async (): Promise<void> => {
      click(named<HTMLButtonElement>('button', 'Show the session panel')!);
      const sheet = await waitFor(() =>
        document.querySelector('[role="dialog"][aria-label="Session panel"]'),
      );
      click(
        Array.from(sheet.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find(
          (tab) => tab.textContent === 'Files',
        )!,
      );
    };
    await openFiles();
    await waitFor(() => row('challenges'));
    click(named<HTMLButtonElement>('[role="dialog"] button', 'Close')!);
    await waitFor(() => document.querySelector('[role="dialog"]') === null);

    // The turn completes while the sheet (and so the Files tab) is closed.
    turnDone = true;
    const lastSeq = workerBySlug('star-trails').summary.lastSeq;
    streams
      .at(-1)!
      .emit(makeEvent(lastSeq + 1, 'turn.completed', { turnId: 't-9', stopReason: 'end_turn' }));
    await settle();

    await openFiles();
    await waitFor(() => row('NOTES.md, new'));
  });

  it('keeps the keyboard in the tree when a refresh replaces the focused row', async () => {
    openFilesPanel('sleigh-bus', ['challenges']);
    let fixed = false;
    let hold: Promise<void> | undefined;
    const record = workspaceRequests((call) =>
      call === 'tree?path=challenges' && !fixed ? workspaceError('internal') : undefined,
    );
    await renderApp({
      route: routeOf('sleigh-bus'),
      respond: async (request) => {
        const answer = record.respond(request);
        if (request.searchParams.get('path') === 'infra' && hold !== undefined) await hold;
        return answer;
      },
    });
    // Enter on a folder's error row: the row becomes a loading row, then the folder's entries.
    const failed = await waitFor(() =>
      rows().find((candidate) =>
        candidate.getAttribute('aria-label')?.startsWith('Could not load this folder'),
      ),
    );
    fixed = true;
    failed.focus();
    press(failed, 'Enter');
    await waitFor(() => row('IDEAS.md, new'));
    expect(focused()).toBe(row('challenges'));
    press(focused()!, 'ArrowDown');
    expect(focused()).toBe(row('forensics_medium_christmas-bauble_qr'));

    // ArrowRight into a folder's loading row, then its listing arrives.
    let release = (): void => undefined;
    hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    row('infra')!.focus();
    press(focused()!, 'ArrowRight');
    const loading = await waitFor(() => rows().find((r) => r.getAttribute('aria-busy') === 'true'));
    press(focused()!, 'ArrowRight');
    expect(focused()).toBe(loading);
    release();
    hold = undefined;
    await waitFor(() => row('ansible'));
    expect(focused()).toBe(row('infra'));
    press(focused()!, 'End');
    expect(focused()).toBe(row('game.toml'));
  });

  it('leaves focus where the user moved it when the focused row goes away', async () => {
    openFilesPanel('sleigh-bus');
    let release = (): void => undefined;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    await renderApp({
      route: routeOf('sleigh-bus'),
      respond: async (request) => {
        if (request.searchParams.get('path') === 'challenges') await hold;
        return undefined;
      },
    });
    await waitFor(() => row('challenges'));
    row('challenges')!.focus();
    press(focused()!, 'ArrowRight');
    const loading = await waitFor(() => rows().find((r) => r.getAttribute('aria-busy') === 'true'));
    press(focused()!, 'ArrowRight');
    expect(focused()).toBe(loading);
    filterField().focus();
    release();
    await waitFor(() => row('IDEAS.md, new'));
    expect(focused()).toBe(filterField());
  });

  it('lives in the panel sheet on phones, with the filter above the tree', async () => {
    await renderApp({ route: routeOf('sleigh-bus'), mobile: true });
    click(named<HTMLButtonElement>('button', 'Show the session panel')!);
    const sheet = await waitFor(() =>
      document.querySelector('[role="dialog"][aria-label="Session panel"]'),
    );
    click(
      Array.from(sheet.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find(
        (tab) => tab.textContent === 'Files',
      )!,
    );
    await waitFor(() => row('challenges'));
    expect(sheet.querySelector('input[aria-label="Filter files"]')).not.toBeNull();
    expect(sheet.querySelector('[role="tabpanel"] [role="tree"]')).not.toBeNull();

    // A file takes the screen, under a back button; the sheet closes.
    click(row('README.md, modified')!);
    const back = await waitFor(() =>
      named<HTMLButtonElement>('button', 'Back to the conversation'),
    );
    await waitFor(
      () => document.querySelector('[role="dialog"][aria-label="Session panel"]') === null,
    );
    // The file's content loads after the navigation: wait for it rather than race it.
    await waitFor(() => hasText('Les challenges du CTF de Noël 2026'));
    click(back);
    await waitFor(() => named('button', 'Back to the conversation') === null);
    expect(hasText('Les challenges du CTF de Noël 2026')).toBe(false);
  });
});
