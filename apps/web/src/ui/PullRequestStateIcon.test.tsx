// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest';
import { cleanup, render } from '../../test/dom';
import { PullRequestStateIcon } from './PullRequestStateIcon';

afterEach(() => {
  cleanup();
});

it.each([
  ['open', 'pull-request', 'text-green'],
  ['draft', 'pull-request-draft', 'text-ink-3'],
  ['merged', 'merge', 'text-violet'],
  ['closed', 'pull-request-closed', 'text-red'],
] as const)('draws a %s pull request with its own shape and colour', (state, icon, colour) => {
  render(<PullRequestStateIcon state={state} />);
  const glyph = document.querySelector('svg[data-icon]');
  expect(glyph?.getAttribute('data-icon')).toBe(icon);
  expect(glyph?.getAttribute('class')).toContain(colour);
  expect(glyph?.getAttribute('aria-hidden')).toBe('true');
});
