// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { shellExtensions } from '../../../app/registry';
import type { ShellExtensions } from '../../../shell/extensions';
import { hasText, renderApp, waitFor } from '../../../../test/app';
import { cleanup, click } from '../../../../test/dom';
import { workerBySlug } from '../../../../test/fixtures/v2';

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

/** The app's extensions without the registered Review tab. */
const withoutReview: ShellExtensions = {
  ...shellExtensions,
  sidePanelTabs: shellExtensions.sidePanelTabs.filter((tab) => tab.id !== 'review'),
};

/** The app's extensions with a stand-in Review side panel tab. */
const withReview: ShellExtensions = {
  ...withoutReview,
  sidePanelTabs: [
    ...withoutReview.sidePanelTabs,
    {
      id: 'review',
      label: 'Review',
      icon: 'review',
      Component: () => <p>Review summary</p>,
    },
  ],
};

/** Route of christmas-bauble, whose turn changed three files. */
const route = `/sessions/${workerBySlug('christmas-bauble').summary.id}`;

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

describe('files changed card: Review link', () => {
  it('is absent while no Review panel exists', async () => {
    await renderApp({ route, extensions: withoutReview });
    const card = await filesCard();
    expect(card.querySelector('button')).toBeNull();
  });

  it('opens the Review tab of the side panel', async () => {
    localStorage.setItem('shell.sidePanelOpen', 'false');
    await renderApp({ route, extensions: withReview });
    const card = await filesCard();
    const review = Array.from(card.querySelectorAll('button')).find(
      (button) => button.textContent === 'Review',
    );
    expect(review).toBeDefined();
    click(review!);
    const panel = await waitFor(() => document.querySelector('aside'));
    await waitFor(() => hasText('Review summary', panel));
  });

  it('opens the panel sheet on phones', async () => {
    await renderApp({ route, extensions: withReview, mobile: true });
    const card = await filesCard();
    click(Array.from(card.querySelectorAll('button')).find((b) => b.textContent === 'Review')!);
    const sheet = await waitFor(() => document.querySelector<HTMLElement>('[role="dialog"]'));
    await waitFor(() => hasText('Review summary', sheet));
  });
});
