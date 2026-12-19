// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderApp, waitFor } from '../../../../test/app';
import { cleanup, click } from '../../../../test/dom';
import { workerBySlug } from '../../../../test/fixtures/v2';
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
});
