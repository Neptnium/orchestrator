// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { hasText, named, renderApp, waitFor } from '../../../../test/app';
import { cleanup, click, press } from '../../../../test/dom';
import { makeEvent } from '../../../../test/fixtures';
import type { MockRequest } from '../../../../test/fixtures/v2/contracts.ts';
import { json } from '../../../../test/fixtures/v2/responses';
import { BEAM_VOICE_REPO } from '../../../../test/fixtures/v2/session/documents/data';
import {
  sessionDetail,
  sessionEvents,
  workerBySlug,
} from '../../../../test/fixtures/v2/shared/sessions.ts';
import { resetFilesViews } from '../panels/files/files-view';
import { documentFromKey, documentKey, documentLabel, issueRefOf } from './document-ref';
import { resetOpenDocuments } from './open-documents';

afterEach(() => {
  cleanup();
  resetFilesViews();
  resetOpenDocuments();
  sessionStorage.clear();
  localStorage.clear();
});

/**
 * The page path of a fixture worker.
 *
 * @param slug - Worker slug.
 * @returns `/sessions/:id`.
 */
function sessionPath(slug: string): string {
  return `/sessions/${workerBySlug(slug).summary.id}`;
}

/** The open document tabs in the top bar. */
function tabs(): HTMLAnchorElement[] {
  return Array.from(
    document.querySelectorAll<HTMLAnchorElement>('ul[aria-label="Open documents"] a'),
  );
}

/** The conversation column, hidden while a document shows. */
function conversation(): HTMLElement {
  return document.querySelector<HTMLElement>('h1.sr-only')!.parentElement!;
}

/**
 * The first button of a selector whose text contains a string.
 *
 * @param selector - CSS selector of the buttons.
 * @param text - Part of its text.
 * @returns The button, or null.
 */
function buttonWith(selector: string, text: string): HTMLButtonElement | null {
  return (
    Array.from(document.querySelectorAll<HTMLButtonElement>(selector)).find((element) =>
      element.textContent.includes(text),
    ) ?? null
  );
}

/**
 * Opens the side panel on a tab before the page renders.
 *
 * @param tab - Panel tab id.
 */
function openPanel(tab: string): void {
  localStorage.setItem('shell.sidePanelOpen', 'true');
  localStorage.setItem('shell.sidePanelTab', JSON.stringify(tab));
}

describe('document refs', () => {
  it('round-trips keys and labels', () => {
    for (const doc of [
      { kind: 'file', path: 'src/a b/c.ts' },
      { kind: 'pull', number: 94 },
      { kind: 'issue', ref: 'ENG-4' },
    ] as const) {
      expect(documentFromKey(documentKey(doc))).toEqual(doc);
    }
    expect(documentFromKey('pull:0')).toBeNull();
    expect(documentFromKey('nope')).toBeNull();
    expect(documentLabel({ kind: 'issue', ref: '41' })).toBe('#41');
    expect(documentLabel({ kind: 'file', path: 'a/b/c.lua' })).toBe('c.lua');
    expect(issueRefOf('#41')).toBe('41');
  });
});

describe('center pane documents', () => {
  it('restores a file from its URL, as a tab beside the conversation', async () => {
    const { router } = await renderApp({ route: `${sessionPath('sleigh-bus')}/files/README.md` });
    await waitFor(() => hasText('Les challenges du CTF de Noël 2026'));
    expect(conversation().hidden).toBe(true);
    expect(tabs().map((tab) => tab.textContent)).toEqual(['README.md, File README.md']);
    expect(tabs()[0]?.getAttribute('aria-current')).toBe('page');

    // The session's tab goes back to the conversation; the document keeps its tab.
    click(
      document.querySelector<HTMLAnchorElement>('header a[title^="Back to the conversation"]')!,
    );
    await waitFor(() => router.state.location.pathname === sessionPath('sleigh-bus'));
    expect(conversation().hidden).toBe(false);
    expect(tabs()).toHaveLength(1);
    expect(tabs()[0]?.getAttribute('aria-current')).toBeNull();

    // Back in the browser shows the file again.
    router.history.back();
    await waitFor(() => router.state.location.pathname.endsWith('/files/README.md'));
    await waitFor(() => conversation().hidden);
  });

  it('marks the requested line of a file, and Escape leaves it', async () => {
    const { router } = await renderApp({
      route: `${sessionPath('sleigh-bus')}/files/game.toml?line=2`,
    });
    const region = await waitFor(() =>
      document.querySelector('[role="region"][aria-label="Content of game.toml, line 2"]'),
    );
    press(region, 'Escape');
    await waitFor(() => router.state.location.pathname === sessionPath('sleigh-bus'));
  });

  it('closes tabs: the next one shows, then the conversation', async () => {
    const { router } = await renderApp({ route: `${sessionPath('sleigh-bus')}/files/README.md` });
    await waitFor(() => tabs().length === 1);
    await router.navigate({ to: `${sessionPath('sleigh-bus')}/files/game.toml` });
    await waitFor(() => tabs().length === 2);
    await router.navigate({ to: `${sessionPath('sleigh-bus')}/files/README.md` });
    await waitFor(() => tabs()[0]?.getAttribute('aria-current') === 'page');

    click(named<HTMLButtonElement>('header button', 'Close File README.md')!);
    await waitFor(() => router.state.location.pathname.endsWith('/files/game.toml'));
    expect(tabs().map((tab) => tab.textContent)).toEqual(['game.toml, File game.toml']);
    click(named<HTMLButtonElement>('header button', 'Close File game.toml')!);
    await waitFor(() => router.state.location.pathname === sessionPath('sleigh-bus'));
    expect(tabs()).toHaveLength(0);
  });

  it('says when the viewer may not read the workspace, instead of loading forever', async () => {
    const worker = workerBySlug('sleigh-bus');
    const detail = sessionDetail(worker);
    const reader = {
      ...detail,
      people: {
        owner: { id: detail.ownerId ?? worker.summary.id, name: 'you' },
        collaborators: [],
        canManage: false,
        readAccess: [],
      },
    };
    await renderApp({
      route: `${sessionPath('sleigh-bus')}/files/README.md`,
      streams: { [detail.id]: { status: reader, events: sessionEvents(worker) } },
      respond: (request) =>
        request.method === 'GET' && request.pathname === `/api/sessions/${detail.id}`
          ? json(200, reader)
          : undefined,
    });
    const view = await waitFor(() =>
      document.querySelector<HTMLElement>('section[aria-label="File README.md"]'),
    );
    await waitFor(() => hasText('You cannot read this workspace', view));
    expect(hasText('Loading', view)).toBe(false);
    expect(named<HTMLButtonElement>('section button', 'Download')?.disabled).toBe(true);
  });

  it('lets a line-linked Markdown file switch to its preview', async () => {
    await renderApp({ route: `${sessionPath('sleigh-bus')}/files/README.md?line=3` });
    await waitFor(() =>
      document.querySelector('[role="region"][aria-label="Content of README.md, line 3"]'),
    );
    click(named<HTMLButtonElement>('section button', 'Preview')!);
    await waitFor(
      () => document.querySelector('[role="region"][aria-label^="Content of"]') === null,
    );
    expect(hasText('Les challenges du CTF de Noël 2026')).toBe(true);
  });

  it('says so when a file is gone', async () => {
    await renderApp({ route: `${sessionPath('sleigh-bus')}/files/missing.txt` });
    await waitFor(() =>
      document.querySelector('section[aria-label="File missing.txt"] [role="alert"]'),
    );
  });

  it('opens the pull request from the Info panel, with its description, commits and files', async () => {
    openPanel('info');
    const changes: URLSearchParams[] = [];
    const { router } = await renderApp({
      route: sessionPath('christmas-bauble'),
      respond: (request: MockRequest) => {
        if (request.pathname.endsWith('/workspace/changes')) changes.push(request.searchParams);
        return undefined;
      },
    });
    click(await waitFor(() => named<HTMLButtonElement>('aside button', 'Open')));
    await waitFor(() => router.state.location.pathname.endsWith('/pull/94'));
    const view = await waitFor(() =>
      document.querySelector<HTMLElement>('section[aria-label="Pull request #94"]'),
    );
    await waitFor(() => hasText('Limite les soumissions du challenge', view));
    expect(view.querySelector('header a[href^="https://"]')?.textContent).toContain('Open on');
    expect(hasText('Checks', view)).toBe(true);

    click(named<HTMLButtonElement>('section button', 'Files 3')!);
    expect(view.querySelector('a[href$="/pull/94/files"]')).not.toBeNull();
    // A file opens the pull request's comparison (base..head), not the workspace's uncommitted changes.
    click(
      named<HTMLButtonElement>(
        'section button',
        'Diff for forensics_medium_christmas-bauble_qr/WRITEUP.md',
      )!,
    );
    await waitFor(() => changes.some((query) => query.get('scope') === 'range'));
    const range = changes.find((query) => query.get('scope') === 'range')!;
    expect(range.get('from')).not.toBe(range.get('to'));
    // The linked issue opens in its turn.
    click(await waitFor(() => buttonWith('aside[aria-label="Pull request status"] button', '#41')));
    await waitFor(() => router.state.location.pathname.endsWith('/issues/41'));
  });

  it('shows the git host failure of the description with a retry, the stored part still drawn', async () => {
    await renderApp({
      route: `${sessionPath('christmas-bauble')}/pull/94`,
      mock: { documentPullRequest: 'error' },
    });
    const view = await waitFor(() =>
      document.querySelector<HTMLElement>('section[aria-label="Pull request #94"]'),
    );
    await waitFor(() => view.querySelector('[role="alert"]'));
    expect(hasText('Could not reach the provider', view)).toBe(true);
    expect(named('section button', 'Try again')).not.toBeNull();
    expect(view.querySelector('h2')?.textContent).not.toBe('');
  });

  it('shows a public pull request read without a connection read-only, and says why', async () => {
    await renderApp({
      route: `${sessionPath('christmas-bauble')}/pull/94`,
      mock: { documentPullRequest: 'public' },
    });
    const view = await waitFor(() =>
      document.querySelector<HTMLElement>('section[aria-label="Pull request #94"]'),
    );
    await waitFor(() => hasText('Read from the public repository', view));
    expect(view.querySelector('[role="group"][aria-label="Merge"]')).toBeNull();
    expect(hasText('Settings › Source control', view)).toBe(true);
  });

  it('keeps the merge control when a connection serves the repository', async () => {
    await renderApp({ route: `${sessionPath('christmas-bauble')}/pull/94` });
    const view = await waitFor(() =>
      document.querySelector<HTMLElement>('section[aria-label="Pull request #94"]'),
    );
    await waitFor(() => hasText('Limite les soumissions du challenge', view));
    expect(hasText('Read from the public repository', view)).toBe(false);
  });

  it('falls back to the workspace changes when the host cannot list the files', async () => {
    await renderApp({
      route: `${sessionPath('christmas-bauble')}/pull/94`,
      mock: { documentPullRequest: 'no-files' },
    });
    click(await waitFor(() => buttonWith('section button', 'Files')));
    click(
      await waitFor(() => named<HTMLButtonElement>('section button', 'Show the workspace changes')),
    );
    await waitFor(() => document.querySelector('aside[aria-label="Files"]'));
  });

  it('offers the tracked pull request if the requested number was not found', async () => {
    await renderApp({ route: `${sessionPath('christmas-bauble')}/pull/7` });
    await waitFor(() => hasText("Pull request #7 is not this session's"));
    expect(named('section button', 'Open #94')).not.toBeNull();
  });

  it.each([
    ['pull/3', 'pull/3', 'Validate duplicate submissions', null],
    ['issues/2', 'issues/2', 'Track duplicate submissions', null],
    [
      '-/merge_requests/3',
      'pull/3',
      'Validate duplicate submissions',
      'https://gitlab.example/team/group/project',
    ],
  ])(
    'opens a chat link to another repository document at %s',
    async (target, path, title, repo) => {
      const worker = workerBySlug('christmas-bauble');
      const detail = sessionDetail(worker);
      const base = { ...detail, repoUrl: repo ?? detail.repoUrl };
      const history = sessionEvents(worker);
      const seq = (history.at(-1)?.seq ?? 0) + 1;
      const href = `${base.repoUrl}/${target}`;
      const external = `${new URL(href).origin}/other/project/${target}`;
      const events = [
        ...history,
        makeEvent(seq, 'turn.started', { turnId: 'repository-links' }),
        makeEvent(seq + 1, 'assistant.delta', {
          turnId: 'repository-links',
          messageId: 'repository-documents',
          text: `[Same repository](${href}) and [Other host](${external})`,
        }),
      ];
      const { router } = await renderApp({
        route: sessionPath('christmas-bauble'),
        streams: { [base.id]: { status: { ...base, lastSeq: seq + 1 }, events } },
      });
      const link = await waitFor(() =>
        document.querySelector<HTMLAnchorElement>(`a[href="${href}"]`),
      );
      const externalLink = document.querySelector<HTMLAnchorElement>(`a[href="${external}"]`)!;
      expect(externalLink.target).toBe('_blank');
      if (path === 'pull/3') {
        act(() => {
          externalLink.focus();
        });
        const externalCard = await waitFor(() =>
          document.getElementById(externalLink.getAttribute('aria-describedby') ?? ''),
        );
        const externalAction = named<HTMLAnchorElement>(
          `[id="${externalCard.id}"] a`,
          'Open pull request',
        );
        expect(externalAction?.getAttribute('href')).toBe(external);
      }
      click(externalLink);
      expect(router.state.location.pathname).toBe(sessionPath('christmas-bauble'));
      click(link);
      await waitFor(() => router.state.location.pathname.endsWith(`/${path}`));
      await waitFor(() => hasText(title));
      expect(document.querySelector('[aria-label="Pull request status"]')).toBeNull();
    },
  );

  it.each([
    ['pull/3', 'Pull request #3'],
    ['issues/2', 'Issue #2'],
  ])('opens %s from the hover card and preserves host gestures', async (path, title) => {
    const worker = workerBySlug('christmas-bauble');
    const base = sessionDetail(worker);
    const href = `${base.repoUrl}/${path}`;
    const history = sessionEvents(worker);
    const seq = (history.at(-1)?.seq ?? 0) + 1;
    const { router } = await renderApp({
      route: sessionPath('christmas-bauble'),
      streams: {
        [base.id]: {
          status: { ...base, lastSeq: seq + 1 },
          events: [
            ...history,
            makeEvent(seq, 'turn.started', { turnId: 'repository-chip' }),
            makeEvent(seq + 1, 'assistant.delta', {
              turnId: 'repository-chip',
              messageId: 'repository-preview',
              text: href,
            }),
          ],
        },
      },
    });
    const chip = await waitFor(() =>
      document.querySelector<HTMLAnchorElement>(`a[href="${href}"]`),
    );
    expect(chip.querySelector('svg')).not.toBeNull();
    expect(chip.target).toBe('_blank');
    for (const [type, options] of [
      ['click', { ctrlKey: true }],
      ['click', { metaKey: true }],
      ['auxclick', { button: 1 }],
    ] as const) {
      const event = new MouseEvent(type, { ...options, bubbles: true, cancelable: true });
      act(() => {
        chip.dispatchEvent(event);
      });
      expect(event.defaultPrevented).toBe(false);
    }
    expect(router.state.location.pathname).toBe(sessionPath('christmas-bauble'));
    act(() => {
      chip.focus();
    });
    const card = await waitFor(() =>
      document.getElementById(chip.getAttribute('aria-describedby') ?? ''),
    );
    const primary = named<HTMLAnchorElement>(`[id="${card.id}"] a`, 'Open')!;
    const secondary = named<HTMLAnchorElement>(`[id="${card.id}"] a`, 'Open on GitHub')!;
    expect(secondary.getAttribute('href')).toBe(href);
    expect(secondary.target).toBe('_blank');
    click(secondary);
    expect(router.state.location.pathname).toBe(sessionPath('christmas-bauble'));
    press(chip, 'Tab');
    expect(document.activeElement).toBe(primary);
    expect(card.isConnected).toBe(true);
    click(primary);
    await waitFor(() => router.state.location.pathname.endsWith(`/${path}`));
    expect(document.querySelector(`section[aria-label="${title}"]`)).not.toBeNull();
  });

  it('keeps the preview reachable alongside the issue chip on phones', async () => {
    const { router } = await renderApp({
      route: sessionPath('christmas-bauble'),
      mock: { beamVoiceLinks: true },
      mobile: true,
    });
    const preview = await waitFor(() => named<HTMLButtonElement>('button', 'Preview issue #2'));
    click(preview);
    const secondary = await waitFor(() =>
      named<HTMLAnchorElement>('[role="dialog"] a', 'Open on GitHub'),
    );
    expect(secondary.getAttribute('href')).toBe(`${BEAM_VOICE_REPO}/issues/2`);
    click(named<HTMLAnchorElement>('[role="dialog"] a', 'Open')!);
    await waitFor(() => router.state.location.pathname.endsWith('/issues/2'));
  });

  it('shows the linked issue with its labels, assignees and comments', async () => {
    openPanel('info');
    const { router } = await renderApp({ route: sessionPath('christmas-bauble') });
    click(await waitFor(() => buttonWith('aside button', '#41')));
    await waitFor(() => router.state.location.pathname.endsWith('/issues/41'));
    const view = await waitFor(() =>
      document.querySelector<HTMLElement>('section[aria-label="Issue #41"]'),
    );
    await waitFor(() => hasText('limiter les soumissions', view));
    expect(
      Array.from(view.querySelectorAll('ul[aria-label="Labels"] li')).map((li) => li.textContent),
    ).toEqual(['forensics', 'scoring']);
    expect(hasText('Assigned to you', view)).toBe(true);
    expect(view.querySelectorAll('section[aria-label="Comments"] li')).toHaveLength(2);
    expect(
      view.querySelector('a[href="https://git.example.com/you/cctf-2/issues/41"]'),
    ).not.toBeNull();
  });

  it('says when the tracker cannot be read, and when the session has no issue', async () => {
    await renderApp({
      route: `${sessionPath('christmas-bauble')}/issues/41`,
      mock: { documentIssue: 'error' },
    });
    await waitFor(() => hasText('Could not load the issue'));
    expect(named('section button', 'Retry')).not.toBeNull();
    cleanup();

    await renderApp({ route: `${sessionPath('sleigh-bus')}/issues/41` });
    await waitFor(() => hasText('the repository is private and not connected'));
    expect(document.querySelector('a[href="/settings/source-control"]')?.textContent).toBe(
      'Settings › Source control',
    );
  });

  it('takes the screen on phones, under a back button', async () => {
    const { router } = await renderApp({
      route: `${sessionPath('sleigh-bus')}/files/README.md`,
      mobile: true,
    });
    const back = await waitFor(() =>
      named<HTMLButtonElement>('button', 'Back to the conversation'),
    );
    expect(document.querySelector('ul[aria-label="Open documents"]')).toBeNull();
    click(back);
    await waitFor(() => router.state.location.pathname === sessionPath('sleigh-bus'));
  });
});
