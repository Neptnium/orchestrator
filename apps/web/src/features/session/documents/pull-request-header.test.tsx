// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest';
import { cleanup, render } from '../../../../test/dom';
import { speedTrapPullRequest } from '../../../../test/fixtures/v2/session/panels/info/data';
import { PullRequestHeader } from './PullRequestHeader';

afterEach(() => {
  cleanup();
});

it.each([
  ['open', false, 'Open', 'pull-request', 'text-green'],
  ['open', true, 'Draft', 'pull-request-draft', 'text-ink-3'],
  ['merged', false, 'Merged', 'merge', 'text-violet'],
  ['closed', false, 'Closed', 'pull-request-closed', 'text-red'],
] as const)(
  'draws a %s pull request (draft %s) with its own icon and colour',
  (state, draft, label, icon, colour) => {
    for (const host of ['github', 'gitlab'] as const) {
      render(<PullRequestHeader pr={{ ...speedTrapPullRequest, host, state, draft }} />);
      const glyph = document.querySelector('header svg[data-icon]');
      expect(glyph?.getAttribute('data-icon'), host).toBe(icon);
      expect(glyph?.parentElement?.getAttribute('class'), host).toContain(colour);
      expect(glyph?.parentElement?.textContent, host).toBe(label);
      cleanup();
    }
  },
);
