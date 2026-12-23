// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest';
import { waitFor } from '../../../../test/app';
import { cleanup, render } from '../../../../test/dom';
import {
  POLICY_ALERT_TEXT,
  POLICY_LEAK_URL,
  POLICY_MESSAGE,
} from '../../../../test/fixtures/v2/session/documents/policy-message';
import { Markdown } from './Markdown';

afterEach(cleanup);

/*
 * The end-to-end test's policy step sends this message and checks each part
 * on the real server. Its shape is checked here first: a part the step waits
 * for must exist in what the message draws.
 */
it("draws every part the end-to-end test's policy step waits for", async () => {
  const { container } = render(<Markdown text={POLICY_MESSAGE} />);
  expect(container.querySelector('[role="note"][aria-label="Note"]')?.textContent).toContain(
    POLICY_ALERT_TEXT,
  );
  await waitFor(() => container.querySelector('.katex'));

  // Two diagrams, in this order: the one that is drawn, the one that asks for an image.
  const diagrams = Array.from(container.querySelectorAll('[data-rich]'));
  expect(diagrams).toHaveLength(2);
  const sources = diagrams.map((diagram) => diagram.querySelector('pre')?.textContent ?? '');
  expect(sources[0]).toContain('A[Start] --> B[Drawn]');
  expect(sources[0]).not.toContain(POLICY_LEAK_URL);
  expect(sources[1]).toContain(POLICY_LEAK_URL);
  // One diagram cannot both be drawn and be refused: nothing remote in the first.
  expect(sources[0]).not.toMatch(/https?:|img:|click /);
  await waitFor(() => container.querySelectorAll('iframe[title="Diagram"]').length === 2);

  // In a message the image is a link, never loaded.
  expect(container.querySelector('img')).toBeNull();
  const picture = Array.from(container.querySelectorAll('a')).find(
    (link) => link.textContent === 'Picture',
  );
  expect(picture?.getAttribute('href')).toBe('https://example.invalid/picture.png');
});
