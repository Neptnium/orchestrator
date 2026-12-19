// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderApp, waitFor } from '../../../../test/app';
import { json } from '../../../../test/fixtures/v2/responses';
import { cleanup, click } from '../../../../test/dom';
import { workerBySlug } from '../../../../test/fixtures/v2';
import { fixtureSessionPath } from '../../../../test/fixtures/v2/shared/sessions';
import { resetOpenDocuments } from '../documents/open-documents';

afterEach(() => {
  cleanup();
  localStorage.clear();
  resetOpenDocuments();
  vi.unstubAllGlobals();
});

/** Route of christmas-bauble, whose turn changed three files. */
const route = `/sessions/${workerBySlug('christmas-bauble').summary.id}`;

/** One of the files the turn changed. */
const toml = 'forensics_medium_christmas-bauble_qr/challenge.toml';

/**
 * The files changed card, once the stream replayed it.
 *
 * @returns The card.
 */
function filesCard(): Promise<HTMLElement> {
  return waitFor(() =>
    document.querySelector<HTMLElement>('section[aria-label="3 files changed"]'),
  );
}

/**
 * A button of the card by its text or accessible name.
 *
 * @param card - The card.
 * @param name - Text or `aria-label`.
 * @returns The button.
 */
function cardButton(card: HTMLElement, name: string): HTMLButtonElement {
  const found = Array.from(card.querySelectorAll('button')).find(
    (button) => (button.getAttribute('aria-label') ?? button.textContent) === name,
  );
  if (found === undefined) throw new Error(`No button "${name}"`);
  return found;
}

/**
 * The center pane's document region with this accessible name.
 *
 * @param name - "Changes" or "Diff of <path>".
 * @returns The region.
 */
function documentRegion(name: string): Promise<HTMLElement> {
  return waitFor(() => document.querySelector<HTMLElement>(`section[aria-label="${name}"]`));
}

describe('files changed card (QA3)', () => {
  /** File sections asked to scroll into view; jsdom has no scrollIntoView of its own. */
  let scrolled: string[] = [];
  beforeEach(() => {
    scrolled = [];
    Object.defineProperty(Element.prototype, 'scrollIntoView', {
      configurable: true,
      value(this: HTMLElement) {
        const path = this.dataset['diffPath'];
        if (path !== undefined) scrolled.push(path);
      },
    });
  });
  afterEach(() => {
    Reflect.deleteProperty(Element.prototype, 'scrollIntoView');
  });

  it('opens the turn diff in the center pane, and Back returns to the conversation', async () => {
    const { router } = await renderApp({ route });
    const card = await filesCard();
    click(cardButton(card, 'Review'));
    await waitFor(() => router.state.location.pathname === `${route}/changes`);
    const pane = await documentRegion('Changes');
    // The workspace review, in the center pane rather than the code-review panel.
    await waitFor(() => pane.querySelector('button[aria-label^="Change scope"]'));
    // The conversation stays mounted (stream, draft), hidden under the document.
    expect(card.closest('[hidden]')).not.toBeNull();

    router.history.back();
    await waitFor(() => router.state.location.pathname === route);
    await waitFor(() => card.closest('[hidden]') === null);
  });

  it("opens a file row's diff in the center pane", async () => {
    const { router } = await renderApp({ route });
    const card = await filesCard();
    click(cardButton(card, `Diff of ${toml}`));
    await waitFor(() => router.state.location.pathname === `${route}/changes/${toml}`);
    await documentRegion(`Diff of ${toml}`);
  });

  it('opens from a deep link', async () => {
    await renderApp({ route: `${route}/changes/${toml}` });
    const pane = await documentRegion(`Diff of ${toml}`);
    await waitFor(() => pane.querySelector('button[aria-label^="Change scope"]'));
  });

  it('takes the screen on phones, with a way back', async () => {
    const { router } = await renderApp({ route, mobile: true });
    click(cardButton(await filesCard(), 'Review'));
    await documentRegion('Changes');
    click(
      await waitFor(() =>
        document.querySelector<HTMLButtonElement>('button[aria-label="Back to the conversation"]'),
      ),
    );
    await waitFor(() => router.state.location.pathname === route);
  });

  it('keeps each diff document to its own target, apart from the Files sidebar', async () => {
    const sleigh = fixtureSessionPath('sleigh-bus');
    const { router } = await renderApp({ route: `${sleigh}/changes/src/dispatch.ts` });
    await waitFor(() =>
      document.querySelector('[role="region"][aria-label="Unified diff for src/dispatch.ts"]'),
    );
    // Every change: no file carried over from the previous document.
    await router.navigate({ to: `${sleigh}/changes` });
    const pane = await documentRegion('Changes');
    await waitFor(() => pane.querySelector('button[aria-label^="Diff for src/dispatch.ts"]'));
    expect(pane.querySelector('[role="region"][aria-label^="Unified diff for"]')).toBeNull();
    // The Files sidebar was not pointed at the file.
    localStorage.setItem('shell.sidePanelTab', '"files"');
    expect(document.querySelector('aside [aria-label^="Unified diff for"]')).toBeNull();
  });

  it('scrolls a deep-linked file into view once the changes load', async () => {
    await renderApp({ route: `${fixtureSessionPath('sleigh-bus')}/changes/src/dispatch.ts` });
    await waitFor(() => scrolled.includes('src/dispatch.ts'));
  });

  it('opens a multi-repository path in its checkout, relative to it', async () => {
    const second = 'ee000000-0000-4000-8000-000000000022';
    const repositories = [
      { id: 'root', name: 'example/sleigh-bus', folder: 'sleigh-bus' },
      { id: second, name: 'example/route-planner', folder: 'route-planner' },
    ];
    const respond = ({ pathname }: { pathname: string }) =>
      pathname.endsWith('/workspace/repositories') ? json(200, repositories) : undefined;
    const sleigh = fixtureSessionPath('sleigh-bus');
    const first = await renderApp({
      route: `${sleigh}/changes/sleigh-bus/src/dispatch.ts`,
      respond,
    });
    await waitFor(() =>
      document.querySelector('button[aria-label="Repository: example/sleigh-bus"]'),
    );
    await waitFor(() =>
      document.querySelector('[role="region"][aria-label="Unified diff for src/dispatch.ts"]'),
    );
    await first.router.navigate({ to: `${sleigh}/changes/route-planner/src/plan.ts` });
    await waitFor(() =>
      document.querySelector('button[aria-label="Repository: example/route-planner"]'),
    );
  });
});
