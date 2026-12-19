// @vitest-environment jsdom
import {
  REVIEW_ERROR_CODES,
  type ReviewErrorCode,
  type ReviewRun,
  type SessionReviews,
} from '@app/protocol';
import { focusManager } from '@tanstack/react-query';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  hasText,
  named,
  renderApp,
  settle,
  waitFor,
  type RenderAppOptions,
  type RenderedApp,
} from '../../../../../test/app';
import { cleanup, click } from '../../../../../test/dom';
import {
  FIXTURE_NOW,
  sessionDetail,
  sessionEvents,
  sessionStreams,
  workerBySlug,
  type MockRequest,
  type MockResponse,
} from '../../../../../test/fixtures/v2';
import { error, json } from '../../../../../test/fixtures/v2/responses';
import {
  DELIVERY_COMMAND_ID,
  LONG_PATH,
  REVIEWER_SESSION_ID,
  reviewScenario,
  type ReviewScenarioName,
} from '../../../../../test/fixtures/v2/session/panels/review/data';
import {
  createdRun,
  reviewRefusal,
} from '../../../../../test/fixtures/v2/session/panels/review/fixtures';
import { fixtureSessionPath } from '../../../../../test/fixtures/v2/shared/sessions';
import { resetFilesViews } from '../files/files-view';
import { ENDED_REFRESH_MS, endedSessionRefresh } from './queries';
import { REVIEW_ERROR_MESSAGES } from './review-state';
import { resetReviewerChoices } from './reviewer-choice';

beforeEach(() => {
  // Relative times and durations count from the fixtures' "now"; the clock still runs.
  vi.useFakeTimers({ toFake: ['Date'], shouldAdvanceTime: true });
  vi.setSystemTime(new Date(FIXTURE_NOW));
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  resetReviewerChoices();
  resetFilesViews();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** A response the test releases when it wants. */
interface Held {
  /** The response's promise, handed to `respond`. */
  promise: Promise<MockResponse>;
  /** Sends the response. */
  release: (response: MockResponse) => Promise<void>;
}

/**
 * Holds a response until the test releases it.
 *
 * @returns The held response.
 */
function hold(): Held {
  let resolve: (response: MockResponse) => void = () => undefined;
  const promise = new Promise<MockResponse>((done) => {
    resolve = done;
  });
  return {
    promise,
    release: async (response) => {
      resolve(response);
      await settle();
    },
  };
}

/**
 * A session's reviews in a scenario.
 *
 * @param name - Scenario.
 * @param slug - Fixture worker.
 * @returns The reviews.
 */
function reviewsOf(name: ReviewScenarioName, slug = 'speed-trap'): SessionReviews {
  const { reviews } = reviewScenario(name, workerBySlug(slug));
  if (!('runs' in reviews)) throw new Error(`No reviews in ${name}`);
  return reviews;
}

/**
 * Answers `GET .../reviews` from a value the test changes, as a server that
 * keeps the actions' results would.
 *
 * @param initial - First answer.
 * @returns The state and the matcher of the reviews read.
 */
function liveReviews(initial: SessionReviews) {
  const state = { reviews: initial };
  return {
    state,
    read: (request: MockRequest): MockResponse | undefined =>
      request.method === 'GET' && request.pathname.endsWith('/reviews')
        ? json(200, state.reviews)
        : undefined,
  };
}

/**
 * Opens a fixture session's page on the Review tab and waits for the panel.
 *
 * @param slug - Fixture worker.
 * @param options - Scenario, overrides.
 * @param ready - Selector of what to wait for in the panel.
 * @returns The app and the panel.
 */
async function renderReview(
  slug: string,
  options: Partial<RenderAppOptions> & { scenario?: ReviewScenarioName } = {},
  ready = 'section[aria-label="Review controls"]',
): Promise<{ app: RenderedApp; panel: HTMLElement }> {
  localStorage.setItem('shell.sidePanelTab', '"review"');
  localStorage.setItem('shell.sidePanelOpen', 'true');
  const { scenario, ...rest } = options;
  const app = await renderApp({
    route: fixtureSessionPath(slug),
    ...rest,
    mock: { ...rest.mock, ...(scenario === undefined ? {} : { reviewScenario: scenario }) },
  });
  const panel = await waitFor(() =>
    document.querySelector<HTMLElement>('aside[aria-label="Review"]'),
  );
  await waitFor(() => panel.querySelector(ready));
  return { app, panel };
}

/**
 * The review loop's state line.
 *
 * @param panel - The panel.
 * @returns Its text.
 */
function loopText(panel: HTMLElement): string {
  return panel.querySelector('[data-review-loop]')?.textContent.replace(/\s+/g, ' ').trim() ?? '';
}

/**
 * The button of the panel with an accessible name.
 *
 * @param panel - The panel.
 * @param name - Accessible name (aria-label, else text).
 * @returns The button.
 * @throws When there is none.
 */
function panelButton(panel: HTMLElement, name: string): HTMLButtonElement {
  const found = Array.from(panel.querySelectorAll('button')).find(
    (candidate) => (candidate.getAttribute('aria-label') ?? candidate.textContent.trim()) === name,
  );
  if (found === undefined) throw new Error(`No button "${name}"`);
  return found;
}

/**
 * Focuses an element (a tooltip shows at once on focus).
 *
 * @param element - The element.
 * @returns The tooltip text shown.
 */
function tooltipOf(element: HTMLElement): string | undefined {
  act(() => {
    element.focus();
  });
  return document.querySelector('[role="tooltip"]')?.textContent;
}

/**
 * The review requests the app sent, as "METHOD path".
 *
 * @param app - The app.
 * @returns The requests.
 */
function reviewCalls(app: RenderedApp): string[] {
  return app.requests
    .filter(({ path }) => path.includes('/reviews'))
    .map(({ method, path }) => `${method} ${path}`);
}

describe('Review tab: the review loop', () => {
  it.each([
    ['elf-run', undefined, 'No pull request yet', 'Trigger review', true],
    ['star-trails', undefined, 'Ready to review 065ae1e', 'Trigger review', false],
    ['speed-trap', 'draft', 'Draft · ready to review 065ae1e', 'Trigger review', false],
    ['speed-trap', 'queued', 'Queued · GPT-6.2-Astra · 12s', 'Cancel', false],
    ['sleigh-bus', undefined, 'Reviewing · Opus 5.5 (1M context) · 2m', 'Cancel', false],
    ['christmas-bauble', undefined, 'Approved · 065ae1e', 'Re-run review', false],
    ['speed-trap', undefined, 'Changes requested · 065ae1e', 'Re-run review', false],
    [
      'speed-trap',
      'cancelled',
      'Cancelled · 065ae1e Cancelled from the Review panel.',
      'Trigger review',
      false,
    ],
    [
      'speed-trap',
      'failed',
      'Failed · 065ae1e The reviewer session could not start: its runner did not connect within 2 minutes.',
      'Trigger review',
      false,
    ],
    ['speed-trap', 'closed', 'Pull request merged', 'Trigger review', true],
  ] as const)('%s (%s): "%s", %s', async (slug, scenario, line, action, refused) => {
    const { panel } = await renderReview(slug, { scenario });
    await waitFor(() => loopText(panel) === line);
    const button = panelButton(panel, action);
    expect(button.getAttribute('aria-disabled')).toBe(refused ? 'true' : null);
    // Screen readers hear the state alone, never the ticking elapsed time.
    expect(panel.querySelector('[aria-live="polite"]')?.textContent).not.toMatch(/\d+[sm]\b/);
  });

  it('disables refused actions, with the reason as their tooltip, and sends nothing', async () => {
    const { app, panel } = await renderReview('elf-run');
    const trigger = panelButton(panel, 'Trigger review');
    expect(tooltipOf(trigger)).toBe(REVIEW_ERROR_MESSAGES.no_pull_request);
    click(trigger);
    expect(tooltipOf(panelButton(panel, 'Archive review'))).toBe('No review to archive.');
    click(panelButton(panel, 'Archive review'));
    await settle();
    expect(reviewCalls(app).filter((call) => !call.startsWith('GET'))).toEqual([]);
    expect(
      hasText('No review yet. Reviews start once the agent opens a pull request.', panel),
    ).toBe(true);
  });

  it('refuses a review of a merged pull request', async () => {
    const { panel } = await renderReview('speed-trap', { scenario: 'closed' });
    expect(tooltipOf(panelButton(panel, 'Trigger review'))).toBe(
      REVIEW_ERROR_MESSAGES.pull_request_closed,
    );
  });

  it('triggers a review: requesting, then queued with Cancel', async () => {
    const held = hold();
    const live = liveReviews(reviewsOf('ready', 'star-trails'));
    const run = createdRun(workerBySlug('star-trails').summary.id, null, 'manual');
    const { app, panel } = await renderReview('star-trails', {
      respond: (request) => {
        if (request.method === 'POST' && request.pathname.endsWith('/reviews')) {
          live.state.reviews = { ...live.state.reviews, runs: [run] };
          return held.promise;
        }
        return live.read(request);
      },
    });
    click(panelButton(panel, 'Trigger review'));
    await waitFor(() => loopText(panel) === 'Requesting a review…');
    expect(panelButton(panel, 'Trigger review').getAttribute('aria-disabled')).toBe('true');
    const post = app.requests.find(
      ({ method, path }) => method === 'POST' && path.endsWith('/reviews'),
    );
    expect(post?.body).toEqual({ rerun: false, agent: null });
    await held.release(json(201, run));
    await waitFor(() => loopText(panel).startsWith('Queued'));
    expect(panelButton(panel, 'Cancel')).toBeDefined();
  });

  it('re-runs the review with the reviewer chosen in the menu', async () => {
    const { app, panel } = await renderReview('christmas-bauble');
    click(panelButton(panel, 'Reviewer: Opus 5.5 (1M context)'));
    const sol = await waitFor(() =>
      Array.from(document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')).find((item) =>
        hasText('GPT-6.2-Sol', item),
      ),
    );
    click(sol);
    await waitFor(() => panel.querySelector('[aria-label="Reviewer: GPT-6.2-Sol"]'));
    click(panelButton(panel, 'Re-run review'));
    await settle();
    const post = app.requests.find(
      ({ method, path }) => method === 'POST' && path.endsWith('/reviews'),
    );
    expect(post?.body).toEqual({
      rerun: true,
      agent: { driver: 'codex', model: 'gpt-6.2-sol', effort: null },
    });
  });

  it.each([
    'no_pull_request',
    'pull_request_closed',
    'pull_request_draft',
    'review_in_progress',
    'already_reviewed',
  ] as const)('shows the refusal %s of a review request', async (code) => {
    const { panel } = await renderReview('star-trails', {
      respond: (request) =>
        request.method === 'POST' && request.pathname.endsWith('/reviews')
          ? reviewRefusal(code)
          : undefined,
    });
    click(panelButton(panel, 'Trigger review'));
    const alert = await waitFor(() => panel.querySelector('[role="alert"]'));
    expect(alert.textContent).toBe(REVIEW_ERROR_MESSAGES[code]);
    if (code === 'already_reviewed') {
      // The panel could not foresee it (the server knew better): it offers a re-run.
      expect(panelButton(panel, 'Re-run review')).toBeDefined();
    }
  });

  it('cancels at once, and comes back when the server refuses', async () => {
    const held = hold();
    const { panel } = await renderReview('speed-trap', {
      scenario: 'queued',
      respond: (request) => (request.pathname.endsWith('/cancel') ? held.promise : undefined),
    });
    click(panelButton(panel, 'Cancel'));
    await waitFor(() => loopText(panel).startsWith('Cancelled'));
    await held.release(reviewRefusal('already_finished'));
    await waitFor(() => loopText(panel).startsWith('Queued'));
    expect(panel.querySelector('[role="alert"]')?.textContent).toBe(
      REVIEW_ERROR_MESSAGES.already_finished,
    );
  });

  it('keeps a cancelled run once the server agrees', async () => {
    const queued = reviewsOf('queued');
    const live = liveReviews(queued);
    const run = queued.runs[0]!;
    const cancelled: ReviewRun = {
      ...run,
      status: 'cancelled',
      endedAt: FIXTURE_NOW,
      reason: 'Cancelled.',
    };
    const { panel } = await renderReview('speed-trap', {
      respond: (request) => {
        if (request.pathname.endsWith('/cancel')) {
          live.state.reviews = { ...queued, runs: [cancelled] };
          return json(200, cancelled);
        }
        return live.read(request);
      },
    });
    click(panelButton(panel, 'Cancel'));
    await waitFor(() => loopText(panel) === 'Cancelled · 065ae1e Cancelled.');
    await settle();
    expect(loopText(panel)).toBe('Cancelled · 065ae1e Cancelled.');
    expect(panelButton(panel, 'Trigger review')).toBeDefined();
  });
});

describe('Review tab: the latest review', () => {
  it('groups the comments by file, whole-file and line order inside a file', async () => {
    const { panel } = await renderReview('reindeer-tracker');
    const comments = await waitFor(() => panel.querySelector('ul[aria-label="Comments"]'));
    const files = Array.from(comments.querySelectorAll(':scope > li')).map((item) =>
      item.querySelector('[title]')?.getAttribute('title'),
    );
    expect(files).toEqual([
      'osint_multi_speed-trap_qr/checker.py',
      'osint_multi_speed-trap_qr/README.2.md',
      LONG_PATH,
    ]);
    const first = comments.querySelector(':scope > li')!;
    expect(first.textContent).toMatch(/Line 12.*Suggestion.*Line 58.*Blocking/s);
    expect(hasText('Whole file', comments)).toBe(true);
    expect(hasText('Nit', comments)).toBe(true);
    // The long comment starts folded.
    const more = panelButton(panel, 'Show more');
    expect(more.getAttribute('aria-expanded')).toBe('false');
    click(more);
    expect(panelButton(panel, 'Show less').getAttribute('aria-expanded')).toBe('true');
  });

  it('reads the summary and the delivery line of a delivered review', async () => {
    const { panel } = await renderReview('speed-trap');
    await waitFor(() => hasText('2 comments, sent to the agent.', panel));
    expect(hasText('The challenge works; two things to fix before merging.', panel)).toBe(true);
    expect(
      Array.from(panel.querySelectorAll('button')).some((b) => b.textContent === 'Send to agent'),
    ).toBe(false);
  });

  it('sends the comments to the agent: sending, then sent, and the badge goes', async () => {
    const undelivered = reviewsOf('changes-undelivered', 'reindeer-tracker');
    const live = liveReviews(undelivered);
    const held = hold();
    const { app, panel } = await renderReview('reindeer-tracker', {
      respond: (request) =>
        request.pathname.endsWith('/deliver') ? held.promise : live.read(request),
    });
    await waitFor(() => named('header button', 'Review, 4 to send'));
    const send = panelButton(panel, 'Send to agent');
    act(() => {
      send.focus();
    });
    click(send);
    await waitFor(() => hasText('4 comments, sending to the agent…', panel));
    const run = undelivered.runs[0]!;
    live.state.reviews = {
      ...undelivered,
      runs: [{ ...run, delivery: { commandId: DELIVERY_COMMAND_ID, deliveredAt: FIXTURE_NOW } }],
    };
    await held.release(json(202, { commandId: DELIVERY_COMMAND_ID }));
    await waitFor(() => hasText('4 comments, sent to the agent.', panel));
    // The button is gone: focus is on the line saying the comments were sent.
    await waitFor(() => document.activeElement?.textContent === '4 comments, sent to the agent.');
    await waitFor(() => named('header button', 'Review'));
    expect(app.requests.filter(({ path }) => path.endsWith('/deliver'))).toHaveLength(1);
  });

  it.each(['not_completed', 'already_delivered', 'session_closed'] as const)(
    'comes back from a refused delivery (%s)',
    async (code) => {
      const { panel } = await renderReview('reindeer-tracker', {
        respond: (request) =>
          request.pathname.endsWith('/deliver') ? reviewRefusal(code) : undefined,
      });
      click(panelButton(panel, 'Send to agent'));
      const alert = await waitFor(() => panel.querySelector('[role="alert"]'));
      expect(alert.textContent).toBe(REVIEW_ERROR_MESSAGES[code]);
      expect(hasText('4 comments, not sent to the agent yet.', panel)).toBe(true);
    },
  );

  it('does not send to a session that ended', async () => {
    const fixture = workerBySlug('reindeer-tracker');
    const stopped = { ...sessionDetail(fixture), status: 'stopped' as const };
    const { app, panel } = await renderReview('reindeer-tracker', {
      streams: {
        ...sessionStreams(),
        [stopped.id]: { status: stopped, events: sessionEvents(fixture) },
      },
      respond: (request) =>
        request.method === 'GET' && request.pathname === `/api/sessions/${stopped.id}`
          ? json(200, stopped)
          : undefined,
    });
    const send = panelButton(panel, 'Send to agent');
    expect(send.getAttribute('aria-disabled')).toBe('true');
    expect(tooltipOf(send)).toBe(REVIEW_ERROR_MESSAGES.session_closed);
    click(send);
    await settle();
    expect(app.requests.some(({ path }) => path.endsWith('/deliver'))).toBe(false);
  });

  it('opens a commented file in the center pane', async () => {
    const { app, panel } = await renderReview('speed-trap');
    click(panelButton(panel, 'Open osint_multi_speed-trap_qr/README.2.md in Files'));
    await waitFor(() =>
      document.querySelector('section[aria-label="File osint_multi_speed-trap_qr/README.2.md"]'),
    );
    await waitFor(() => app.requests.some(({ path }) => path.endsWith('/workspace/file')));
  });

  it('archives the latest review from the controls, at once', async () => {
    const held = hold();
    const { app, panel } = await renderReview('christmas-bauble', {
      respond: (request) => (request.method === 'PATCH' ? held.promise : undefined),
    });
    click(panelButton(panel, 'Archive review'));
    await waitFor(() => hasText('No review yet.', panel));
    expect(app.requests.find(({ method }) => method === 'PATCH')?.body).toEqual({ archived: true });
    await held.release(reviewRefusal('not_finished'));
    await waitFor(() => panel.querySelector('article'));
    expect(panel.querySelector('[role="alert"]')?.textContent).toBe(
      REVIEW_ERROR_MESSAGES.not_finished,
    );
  });
});

describe('Review tab: the history', () => {
  it('lists twelve earlier runs, newest first, with trigger, commit, state and duration', async () => {
    const { panel } = await renderReview('speed-trap', { scenario: 'history' });
    const list = await waitFor(() => panel.querySelector('ul[aria-label="Earlier reviews"]'));
    const rows = Array.from(list.querySelectorAll(':scope > li > button'));
    expect(rows).toHaveLength(12);
    expect(rows[0]!.textContent).toBe('Changes requested Auto review · 9c41d7a · 4m 7m ago');
    expect(rows[1]!.textContent).toMatch(/Cancelled.*Auto review · 3f0e2b8/);
    expect(rows[3]!.textContent).toMatch(/Failed.*Manual/);
    expect(hasText('Show archived reviews (2)', panel)).toBe(true);
    // Expand one to read it.
    click(rows[0] as HTMLElement);
    expect(rows[0]!.getAttribute('aria-expanded')).toBe('true');
    expect(hasText('2 comments, sent to the agent.', list)).toBe(true);
  });

  it('archives an earlier run at once, and brings it back when refused', async () => {
    const held = hold();
    const { panel } = await renderReview('speed-trap', {
      scenario: 'history',
      respond: (request) => (request.method === 'PATCH' ? held.promise : undefined),
    });
    const list = await waitFor(() => panel.querySelector('ul[aria-label="Earlier reviews"]'));
    click(list.querySelector<HTMLElement>(':scope > li > button')!);
    const archive = Array.from(list.querySelectorAll('button')).find(
      (b) => b.textContent === 'Archive review',
    )!;
    act(() => {
      archive.focus();
    });
    click(archive);
    await waitFor(() => hasText('Show archived reviews (3)', panel));
    // The row left the list: focus is on the archived reviews' toggle.
    await waitFor(() => document.activeElement?.textContent === 'Show archived reviews (3)');
    expect(list.querySelectorAll(':scope > li')).toHaveLength(11);
    await held.release(reviewRefusal('not_finished'));
    await waitFor(() => hasText('Show archived reviews (2)', panel));
    expect(list.querySelectorAll(':scope > li')).toHaveLength(12);
    // The row that failed is back, closed: the section says what happened.
    const alert = await waitFor(() =>
      panel.querySelector('section[aria-label="Review history"] [role="alert"]'),
    );
    expect(alert.textContent).toBe(
      `Could not archive the review. ${REVIEW_ERROR_MESSAGES.not_finished}`,
    );
  });

  it('refuses Restore of a review whose Archive is still on its way', async () => {
    const held = hold();
    const { app, panel } = await renderReview('christmas-bauble', {
      respond: (request) => (request.method === 'PATCH' ? held.promise : undefined),
    });
    // Archived from the controls: the run moves to the archived list at once.
    click(panelButton(panel, 'Archive review'));
    click(await waitFor(() => panelButton(panel, 'Show archived reviews (1)')));
    const archived = await waitFor(() =>
      panel.querySelector<HTMLElement>('ul[aria-label="Archived reviews"]:not([hidden])'),
    );
    click(archived.querySelector<HTMLElement>(':scope > li > button')!);
    const restore = Array.from(archived.querySelectorAll('button')).find((b) =>
      b.textContent.includes('Restore'),
    )!;
    expect(restore.getAttribute('aria-disabled')).toBe('true');
    click(restore);
    await settle();
    expect(app.requests.filter(({ method }) => method === 'PATCH')).toHaveLength(1);
    await held.release(
      json(200, { ...reviewsOf('approved', 'christmas-bauble').runs[0]!, archivedAt: FIXTURE_NOW }),
    );
  });

  it('says when restoring the only review fails, though the history was gone meanwhile', async () => {
    const approved = reviewsOf('approved', 'christmas-bauble');
    const archivedOnly: SessionReviews = {
      ...approved,
      runs: [{ ...approved.runs[0]!, archivedAt: FIXTURE_NOW }],
    };
    const live = liveReviews(archivedOnly);
    const held = hold();
    const { panel } = await renderReview('christmas-bauble', {
      respond: (request) => (request.method === 'PATCH' ? held.promise : live.read(request)),
    });
    await waitFor(() => hasText('No review yet.', panel));
    click(panelButton(panel, 'Show archived reviews (1)'));
    const archived = await waitFor(() =>
      panel.querySelector<HTMLElement>('ul[aria-label="Archived reviews"]:not([hidden])'),
    );
    click(archived.querySelector<HTMLElement>(':scope > li > button')!);
    const restore = Array.from(archived.querySelectorAll('button')).find(
      (b) => b.textContent === 'Restore',
    )!;
    act(() => {
      restore.focus();
    });
    click(restore);
    // Restored at once: it is the latest review, and no history is left to show.
    await waitFor(() => panel.querySelector('section[aria-label="Review summary"] article'));
    expect(panel.querySelector('section[aria-label="Review history"]')).toBeNull();
    // Focus, lost with the row, goes to the section that now shows the review.
    await waitFor(
      () =>
        document.activeElement ===
        panel.querySelector('section[aria-label="Review summary"] h2 button'),
    );
    await held.release(error(500, 'Internal Server Error', 'Database unavailable'));
    const alert = await waitFor(() =>
      panel.querySelector('section[aria-label="Review history"] [role="alert"]'),
    );
    expect(alert.textContent).toBe('Could not restore the review. Database unavailable');
    expect(hasText('No review yet.', panel)).toBe(true);
  });

  it('says when bringing an archived run back fails', async () => {
    const { panel } = await renderReview('speed-trap', {
      scenario: 'history',
      respond: (request) =>
        request.method === 'PATCH'
          ? error(500, 'Internal Server Error', 'Database unavailable')
          : undefined,
    });
    click(panelButton(panel, 'Show archived reviews (2)'));
    const archived = await waitFor(() =>
      panel.querySelector<HTMLElement>('ul[aria-label="Archived reviews"]:not([hidden])'),
    );
    click(archived.querySelector<HTMLElement>(':scope > li > button')!);
    click(
      Array.from(archived.querySelectorAll('button')).find((b) => b.textContent === 'Restore')!,
    );
    const alert = await waitFor(() =>
      panel.querySelector('section[aria-label="Review history"] [role="alert"]'),
    );
    expect(alert.textContent).toBe('Could not restore the review. Database unavailable');
    expect(
      hasText('Show archived reviews (2)', panel) || hasText('Hide archived reviews', panel),
    ).toBe(true);
    expect(archived.querySelectorAll(':scope > li')).toHaveLength(2);
  });

  it('brings an archived run back', async () => {
    const { app, panel } = await renderReview('speed-trap', { scenario: 'history' });
    click(panelButton(panel, 'Show archived reviews (2)'));
    const archived = await waitFor(() =>
      panel.querySelector<HTMLElement>('ul[aria-label="Archived reviews"]:not([hidden])'),
    );
    expect(archived.querySelectorAll(':scope > li')).toHaveLength(2);
    expect(hasText('Archived', archived)).toBe(true);
    click(archived.querySelector<HTMLElement>(':scope > li > button')!);
    click(
      Array.from(archived.querySelectorAll('button')).find((b) => b.textContent === 'Restore')!,
    );
    await waitFor(() => app.requests.some(({ method }) => method === 'PATCH'));
    expect(app.requests.find(({ method }) => method === 'PATCH')?.body).toEqual({
      archived: false,
    });
  });
});

describe('Review tab: after the session ended', () => {
  afterEach(() => {
    focusManager.setFocused(undefined);
  });

  /**
   * The reads of the reviews and the pull request so far.
   *
   * @param app - The app.
   * @returns Their count.
   */
  function reads(app: RenderedApp): number {
    return app.requests.filter(
      ({ method, path }) =>
        method === 'GET' && (path.endsWith('/reviews') || path.endsWith('/pull-request')),
    ).length;
  }

  it('reads the pull request and reviews again on focus once no frame can come', async () => {
    const fixture = workerBySlug('speed-trap');
    const stopped = { ...sessionDetail(fixture), status: 'stopped' as const };
    const { app } = await renderReview('speed-trap', {
      streams: {
        ...sessionStreams(),
        [stopped.id]: { status: stopped, events: sessionEvents(fixture) },
      },
      respond: (request) =>
        request.method === 'GET' && request.pathname === `/api/sessions/${stopped.id}`
          ? json(200, stopped)
          : undefined,
    });
    await settle();
    const before = reads(app);
    act(() => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    await waitFor(() => reads(app) >= before + 2);
  });

  it('leaves the reads to the frames while the session runs', async () => {
    const { app } = await renderReview('speed-trap');
    await settle();
    const before = reads(app);
    act(() => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    await settle();
    expect(reads(app)).toBe(before);
  });

  it('polls only once the session ended', () => {
    expect(endedSessionRefresh(false)).toEqual({});
    expect(endedSessionRefresh(true)).toEqual({
      refetchInterval: ENDED_REFRESH_MS,
      refetchOnWindowFocus: 'always',
    });
  });

  it('reads the pull request again after a refused review request', async () => {
    const { app, panel } = await renderReview('star-trails', {
      respond: (request) =>
        request.method === 'POST' && request.pathname.endsWith('/reviews')
          ? reviewRefusal('pull_request_closed')
          : undefined,
    });
    const before = app.requests.filter(({ path }) => path.endsWith('/pull-request')).length;
    click(panelButton(panel, 'Trigger review'));
    await waitFor(
      () => app.requests.filter(({ path }) => path.endsWith('/pull-request')).length > before,
    );
  });
});

describe('Review tab: live updates and other states', () => {
  it('follows the reviews and pull-request frames of the session stream', async () => {
    const { app, panel } = await renderReview('star-trails');
    await waitFor(() => loopText(panel) === 'Ready to review 065ae1e');
    const stream = app.streams[0]!;
    act(() => {
      stream.send('reviews', reviewsOf('reviewing', 'star-trails'));
    });
    await waitFor(() => loopText(panel).startsWith('Reviewing'));
    expect(panelButton(panel, 'Cancel')).toBeDefined();
    const merged = reviewScenario('closed', workerBySlug('star-trails')).pullRequest;
    act(() => {
      stream.send('pull-request', merged);
      stream.send('reviews', reviewsOf('closed', 'star-trails'));
    });
    await waitFor(() => loopText(panel) === 'Pull request merged');
    expect(panelButton(panel, 'Trigger review').getAttribute('aria-disabled')).toBe('true');
  });

  it('keeps a live frame over an older read that answers after it', async () => {
    const reads = [hold(), hold()];
    let read = 0;
    const { app, panel } = await renderReview(
      'star-trails',
      {
        respond: (request) =>
          request.method === 'GET' && request.pathname.endsWith('/reviews')
            ? reads[read++]?.promise
            : undefined,
      },
      '[role="status"]',
    );
    // The read started before the review did; the frame says it is running.
    act(() => {
      app.streams[0]!.send('reviews', reviewsOf('reviewing', 'star-trails'));
    });
    await waitFor(() => loopText(panel).startsWith('Reviewing'));
    for (const held of reads) await held.release(json(200, reviewsOf('ready', 'star-trails')));
    await settle();
    expect(loopText(panel)).toMatch(/^Reviewing/);
    expect(panelButton(panel, 'Cancel')).toBeDefined();
  });

  it('keeps a live pull-request frame over an older read', async () => {
    const held = hold();
    const { app, panel } = await renderReview('star-trails', {
      respond: (request) =>
        request.method === 'GET' && request.pathname.endsWith('/pull-request')
          ? held.promise
          : undefined,
    });
    const merged = reviewScenario('closed', workerBySlug('star-trails')).pullRequest;
    act(() => {
      app.streams[0]!.send('pull-request', merged);
    });
    await waitFor(() => loopText(panel) === 'Pull request merged');
    await held.release(json(200, reviewScenario('ready', workerBySlug('star-trails')).pullRequest));
    expect(loopText(panel)).toBe('Pull request merged');
  });

  it('reads the reviews again when the panel opens (frames are not replayed)', async () => {
    const { app } = await renderReview('star-trails');
    const reads = (): number =>
      app.requests.filter(({ method, path }) => method === 'GET' && path.endsWith('/reviews'))
        .length;
    const before = reads();
    const review = named<HTMLButtonElement>('header button', 'Review')!;
    click(review);
    await waitFor(() => document.querySelector('aside[aria-label="Review"]') === null);
    click(review);
    await waitFor(() => document.querySelector('aside[aria-label="Review"]'));
    await waitFor(() => reads() > before);
  });

  it('ignores a frame that does not match the protocol', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { app, panel } = await renderReview('christmas-bauble');
    act(() => {
      app.streams[0]!.send('reviews', { runs: 'nope' });
    });
    await settle();
    expect(loopText(panel)).toBe('Approved · 065ae1e');
  });

  it('shows a loading state until the reviews arrive', async () => {
    const held = hold();
    const { panel } = await renderReview(
      'speed-trap',
      {
        respond: (request) =>
          request.method === 'GET' && request.pathname.endsWith('/reviews')
            ? held.promise
            : undefined,
      },
      '[role="status"]',
    );
    expect(hasText('Loading reviews', panel)).toBe(true);
    await held.release(json(200, reviewsOf('changes-delivered')));
    await waitFor(() => panel.querySelector('section[aria-label="Review controls"]'));
  });

  it('says when the server has no reviews yet', async () => {
    const { panel } = await renderReview(
      'speed-trap',
      { scenario: 'unavailable' },
      '[role="status"]',
    );
    await waitFor(() => hasText('Reviews are not available', panel));
    expect(hasText('This server does not run built-in reviews yet.', panel)).toBe(true);
  });

  it('shows a failed read with Retry', async () => {
    let fail = true;
    const { app, panel } = await renderReview(
      'speed-trap',
      {
        respond: (request) =>
          fail && request.pathname.endsWith('/reviews')
            ? error(500, 'Internal Server Error', 'The reviews could not be read')
            : undefined,
      },
      '[role="alert"]',
    );
    expect(hasText('Could not load the reviews', panel)).toBe(true);
    fail = false;
    const before = reviewCalls(app).length;
    click(panelButton(panel, 'Retry'));
    await waitFor(() => panel.querySelector('section[aria-label="Review controls"]'));
    expect(reviewCalls(app).length).toBeGreaterThan(before);
  });

  it('shows a reviewer session its runs and the worker session', async () => {
    localStorage.setItem('shell.sidePanelTab', '"review"');
    localStorage.setItem('shell.sidePanelOpen', 'true');
    await renderApp({ route: `/sessions/${REVIEWER_SESSION_ID}` });
    const panel = await waitFor(() =>
      document.querySelector<HTMLElement>('aside[aria-label="Review"]'),
    );
    const link = await waitFor(() =>
      panel.querySelector<HTMLAnchorElement>('section[aria-label="Reviewing for"] a'),
    );
    const speedTrap = workerBySlug('speed-trap');
    expect(link.getAttribute('href')).toBe(`/sessions/${speedTrap.summary.id}`);
    await waitFor(() => hasText(speedTrap.title, link));
    expect(hasText('PR #95', link)).toBe(true);
    expect(panel.querySelector('section[aria-label="Review controls"]')).toBeNull();
    expect(hasText('2 comments, sent to the agent.', panel)).toBe(true);
  });

  it('flips Auto review, and says when the server does not keep it', async () => {
    const { app, panel } = await renderReview('speed-trap');
    const toggle = panel.querySelector<HTMLButtonElement>(
      '[role="switch"][aria-label="Auto review"]',
    )!;
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    click(toggle);
    await waitFor(() => panel.querySelector('[role="alert"]'));
    expect(app.requests.find(({ method }) => method === 'PATCH')?.body).toEqual({
      automation: { autoReview: true },
    });
    expect(panel.querySelector('[role="alert"]')?.textContent).toBe(
      'This server does not keep Auto review yet.',
    );
    expect(toggle.getAttribute('aria-checked')).toBe('false');
  });

  it('keeps Auto review on when the server does', async () => {
    const detail = sessionDetail(workerBySlug('speed-trap'));
    const { panel } = await renderReview('speed-trap', {
      respond: (request) =>
        request.method === 'PATCH'
          ? json(200, { ...detail, automation: { ...detail.automation, autoReview: true } })
          : undefined,
    });
    const toggle = panel.querySelector<HTMLButtonElement>(
      '[role="switch"][aria-label="Auto review"]',
    )!;
    click(toggle);
    await settle();
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    expect(panel.querySelector('[role="alert"]')).toBeNull();
  });

  it('puts Auto review back when the change fails', async () => {
    const held = hold();
    const { app, panel } = await renderReview('speed-trap', {
      respond: (request) => (request.method === 'PATCH' ? held.promise : undefined),
    });
    const toggle = panel.querySelector<HTMLButtonElement>(
      '[role="switch"][aria-label="Auto review"]',
    )!;
    act(() => {
      toggle.focus();
    });
    click(toggle);
    await waitFor(() => toggle.getAttribute('aria-checked') === 'true');
    // Pending: refused but still focused, and a second press sends nothing.
    expect(toggle.getAttribute('aria-disabled')).toBe('true');
    expect(document.activeElement).toBe(toggle);
    click(toggle);
    expect(app.requests.filter(({ method }) => method === 'PATCH')).toHaveLength(1);
    await held.release(error(500, 'Internal Server Error', 'Database unavailable'));
    await waitFor(() => toggle.getAttribute('aria-checked') === 'false');
    expect(panel.querySelector('[role="alert"]')?.textContent).toBe('Database unavailable');
  });

  it('shows in the panel sheet on phones', async () => {
    localStorage.setItem('shell.sidePanelTab', '"review"');
    await renderApp({ route: fixtureSessionPath('speed-trap'), mobile: true });
    click(named<HTMLButtonElement>('button', 'Show the session panel')!);
    const sheet = await waitFor(() =>
      document.querySelector<HTMLElement>('[role="dialog"][aria-label="Session panel"]'),
    );
    const tab = Array.from(sheet.querySelectorAll('[role="tab"]')).find(
      (t) => t.textContent === 'Review',
    );
    expect(tab?.getAttribute('aria-selected')).toBe('true');
    const panel = await waitFor(() =>
      sheet.querySelector<HTMLElement>('[role="tabpanel"][aria-label="Review"]'),
    );
    await waitFor(() => panel.querySelector('section[aria-label="Review summary"] article'));
    expect(hasText('Changes requested', panel)).toBe(true);
  });
});

describe('refusal messages', () => {
  it.each(REVIEW_ERROR_CODES)('%s has a message', (code: ReviewErrorCode) => {
    expect(REVIEW_ERROR_MESSAGES[code]).toMatch(/\.$/);
  });
});
