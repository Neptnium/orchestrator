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
    named<HTMLAnchorElement>('main a', '#87 Improve keyboard navigation, Open, Checks passing'),
  );
  expect(open.href).toBe(GITHUB + '87#discussion');
  expect(open.target).toBe('_blank');
  expect(open.rel).toBe('noopener noreferrer');
  expect(
    document.querySelectorAll('main a[aria-label^="#87 Improve keyboard navigation"]'),
  ).toHaveLength(2);
  expect(named('main a', '#88 Draft changes, Draft')).not.toBeNull();
  expect(named('main a', '#89 Merged changes, Merged, Checks passing')).not.toBeNull();
  expect(named('main a', '#90 Closed changes, Closed, Checks passing')).not.toBeNull();
  expect(named('main a', '#91 group/sub/repo')?.getAttribute('href')).toBe(GITLAB + '91');
  expect(calls).toEqual([
    [GITHUB + '87', GITHUB + '88', GITHUB + '89', GITHUB + '90', GITLAB + '91'],
  ]);
});

it('shows repository, branches, author, checks, review and update time on hover or focus', async () => {
  await showMessage();
  const anchor = await waitFor(() =>
    named<HTMLAnchorElement>('main a', '#87 Improve keyboard navigation, Open, Checks passing'),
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
        '#87 Improve keyboard navigation, Open, Checks passing',
      ),
    ),
  );
  const card = await waitFor(() => named('[role="dialog"]', 'Pull request #87'));
  expect(card.querySelector('a')?.href).toBe(GITHUB + '87#discussion');
});
