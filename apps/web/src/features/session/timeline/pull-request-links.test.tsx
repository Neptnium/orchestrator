// @vitest-environment jsdom
import type { PullRequestPreview } from '@app/protocol';
import { act } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { named, renderApp, waitFor } from '../../../../test/app';
import { cleanup, click, press } from '../../../../test/dom';
import { makeEvent } from '../../../../test/fixtures';
import { sessionDetail, sessionEvents, workerBySlug } from '../../../../test/fixtures/v2';
import { json } from '../../../../test/fixtures/v2/responses';

const GITHUB = 'https://github.com/acme/widgets/pull/';
const GITLAB = 'https://gitlab.example/group/sub/repo/-/merge_requests/';

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

const metadata: PullRequestPreview = {
  title: 'Improve keyboard navigation',
  state: 'open',
  head: 'keyboard-navigation',
  base: 'main',
  author: 'octocat',
  checks: { state: 'passing', items: [{ name: 'build', state: 'passing' }] },
  reviewState: 'approved',
  updatedAt: '2026-12-10T12:00:00.000Z',
};

async function showMessage(mobile = false) {
  const fixture = workerBySlug('sleigh-bus');
  const session = sessionDetail(fixture);
  const history = sessionEvents(fixture);
  const next = history.at(-1)!.seq + 1;
  const calls: string[][] = [];
  await renderApp({
    route: `/sessions/${session.id}`,
    mobile,
    streams: {
      [session.id]: {
        status: { ...session, lastSeq: next + 1 },
        events: [
          ...history,
          makeEvent(next, 'turn.started', { turnId: 'pr-links' }),
          makeEvent(next + 1, 'assistant.delta', {
            turnId: 'pr-links',
            messageId: 'links',
            text: [
              `[#87](${GITHUB}87#discussion) and ${GITHUB}87`,
              `[#88](${GITHUB}88)`,
              `${GITHUB}89`,
              `${GITHUB}90`,
              `${GITLAB}91`,
            ].join('\n\n'),
          }),
        ],
      },
    },
    respond: ({ pathname, searchParams }) => {
      if (pathname !== `/api/projects/${session.projectId}/pull-requests/lookup`) return undefined;
      const urls = searchParams.getAll('url');
      calls.push(urls);
      return json(
        200,
        urls.map((url): PullRequestPreview | null => {
          if (url === GITHUB + '87') return metadata;
          if (url === GITHUB + '88')
            return { ...metadata, title: 'Draft changes', state: 'draft', checks: null };
          if (url === GITHUB + '89')
            return { ...metadata, title: 'Merged changes', state: 'merged' };
          if (url === GITHUB + '90')
            return { ...metadata, title: 'Closed changes', state: 'closed' };
          return null;
        }),
      );
    },
  });
  return calls;
}

it('batches Markdown and bare links, shares duplicate metadata and renders all PR states', async () => {
  const calls = await showMessage();
  const open = await waitFor(() =>
    named<HTMLAnchorElement>(
      'main a',
      'Open pull request #87 Improve keyboard navigation, Checks passing',
    ),
  );
  expect(open.href).toBe(GITHUB + '87#discussion');
  expect(open.target).toBe('_blank');
  expect(open.rel).toBe('noopener noreferrer');
  expect(
    document.querySelectorAll('main a[aria-label^="Open pull request #87 Improve keyboard"]'),
  ).toHaveLength(2);
  // Each state has its own shape and colour token, and says itself in the name.
  for (const [name, icon, colour] of [
    [
      'Open pull request #87 Improve keyboard navigation, Checks passing',
      'pull-request',
      'text-green',
    ],
    ['Draft pull request #88 Draft changes', 'pull-request-draft', 'text-ink-3'],
    ['Merged pull request #89 Merged changes, Checks passing', 'merge', 'text-violet'],
    ['Closed pull request #90 Closed changes, Checks passing', 'pull-request-closed', 'text-red'],
  ] as const) {
    const chip = named('main a', name);
    expect(chip, name).not.toBeNull();
    const glyph = chip!.querySelector('svg[data-icon]');
    expect(glyph?.getAttribute('data-icon'), name).toBe(icon);
    expect(glyph?.getAttribute('class'), name).toContain(colour);
  }
  // Unknown state (no preview): today's neutral icon.
  const unknown = named('main a', 'Pull request #91 group/sub/repo');
  expect(unknown?.getAttribute('href')).toBe(GITLAB + '91');
  expect(unknown?.querySelector('svg[data-icon]')?.getAttribute('class')).toContain('text-ink-3');
  expect(calls).toEqual([
    [GITHUB + '87', GITHUB + '88', GITHUB + '89', GITHUB + '90', GITLAB + '91'],
  ]);
});

it('shows repository, branches, author, checks, review and update time on hover or focus', async () => {
  await showMessage();
  const anchor = await waitFor(() =>
    named<HTMLAnchorElement>(
      'main a',
      'Open pull request #87 Improve keyboard navigation, Checks passing',
    ),
  );
  act(() => {
    anchor.dispatchEvent(new MouseEvent('pointerover', { bubbles: true }));
  });
  const waitForCard = () =>
    waitFor(() => {
      const id = anchor.getAttribute('aria-describedby');
      return id === null ? null : document.getElementById(id);
    });
  const card = await waitForCard();
  for (const text of [
    'acme/widgets',
    'keyboard-navigation → main',
    'octocat',
    'build',
    'Approved',
  ]) {
    expect(card.textContent).toContain(text);
  }
  expect(card.querySelector('time')?.dateTime).toBe(metadata.updatedAt);
  expect(card.querySelector('a')?.href).toBe(GITHUB + '87#discussion');
  press(anchor, 'Escape');
  expect(card.isConnected).toBe(false);
  act(() => {
    anchor.focus();
  });
  expect((await waitForCard()).textContent).toContain('Improve keyboard navigation');
});

it('opens the details on a phone tap and offers an external link in the card', async () => {
  await showMessage(true);
  click(
    await waitFor(() =>
      named<HTMLButtonElement>(
        'main button',
        'Open pull request #87 Improve keyboard navigation, Checks passing',
      ),
    ),
  );
  const card = await waitFor(() => named('[role="dialog"]', 'Pull request #87'));
  expect(card.querySelector('a')?.href).toBe(GITHUB + '87#discussion');
});

it('draws the four merge request states on GitLab as on GitHub', async () => {
  const fixture = workerBySlug('sleigh-bus');
  const session = sessionDetail(fixture);
  const history = sessionEvents(fixture);
  const next = history.at(-1)!.seq + 1;
  const states = ['open', 'draft', 'merged', 'closed'] as const;
  await renderApp({
    route: `/sessions/${session.id}`,
    streams: {
      [session.id]: {
        status: { ...session, lastSeq: next + 1 },
        events: [
          ...history,
          makeEvent(next, 'turn.started', { turnId: 'mr-links' }),
          makeEvent(next + 1, 'assistant.delta', {
            turnId: 'mr-links',
            messageId: 'links',
            text: states.map((_, index) => `${GITLAB}${String(index + 1)}`).join('\n\n'),
          }),
        ],
      },
    },
    respond: ({ pathname, searchParams }) => {
      if (pathname !== `/api/projects/${session.projectId}/pull-requests/lookup`) return undefined;
      return json(
        200,
        searchParams.getAll('url').map((url) => {
          const state = states[Number(url.slice(GITLAB.length)) - 1]!;
          return { ...metadata, title: `MR ${state}`, state, checks: null };
        }),
      );
    },
  });
  for (const [index, name, icon, colour] of [
    [1, 'Open', 'pull-request', 'text-green'],
    [2, 'Draft', 'pull-request-draft', 'text-ink-3'],
    [3, 'Merged', 'merge', 'text-violet'],
    [4, 'Closed', 'pull-request-closed', 'text-red'],
  ] as const) {
    const label = `${name} pull request #${String(index)} MR ${states[index - 1]!}`;
    const chip = await waitFor(() => named<HTMLAnchorElement>('main a', label));
    const glyph = chip.querySelector('svg[data-icon]');
    expect(glyph?.getAttribute('data-icon'), label).toBe(icon);
    expect(glyph?.getAttribute('class'), label).toContain(colour);
  }
});
