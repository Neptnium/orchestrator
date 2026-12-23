// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest';
import { cleanup, render } from '../../../../test/dom';
import { Markdown } from './Markdown';

afterEach(cleanup);

const SHA = '7fd1a60b01f91b314f59955a4e4d4e80d8edf11d';
const OTHER = 'd0dd1f61b33d64e29d8bc1372a94ef6a2fee76a9';
const ORIGIN = 'https://github.com';

/*
 * What GitHub's renderer links in this text (POST /markdown, context
 * octocat/Hello-World, 2026-12-23): every form outside code, and nothing
 * inside it.
 */
const TEXT = [
  `GH-1 and gh-1, octocat@${SHA}, octocat/Hello-World@${SHA},`,
  `octocat/Spoon-Knife@${OTHER}, octocat@7fd1a60`,
  `and \`GH-1\` \`octocat@7fd1a60\` \`octocat/Spoon-Knife@${OTHER}\`.`,
].join(' ');

it("draws GitHub's other reference forms as links to the pages it resolved, and never inside code", () => {
  const { container } = render(
    <Markdown
      profile="document"
      text={TEXT}
      repository={{ provider: 'github', origin: ORIGIN, path: 'octocat/Hello-World' }}
      rendered={{
        images: [],
        links: [
          { text: 'GH-1', url: `${ORIGIN}/octocat/Hello-World/pull/1` },
          { text: 'gh-1', url: `${ORIGIN}/octocat/Hello-World/pull/1` },
          { text: '7fd1a60', url: `${ORIGIN}/octocat/Hello-World/commit/${SHA}` },
          {
            text: 'octocat/Spoon-Knife@d0dd1f6',
            url: `${ORIGIN}/octocat/Spoon-Knife/commit/${OTHER}`,
          },
          { text: '7fd1a60', url: `${ORIGIN}/octocat/Hello-World/commit/7fd1a60` },
        ],
      }}
    />,
  );
  const links = Array.from(container.querySelectorAll('a'), (link) => [
    link.textContent,
    link.getAttribute('href'),
  ]);
  expect(links).toEqual([
    // Number 1 is a pull request there: both spellings open it.
    [expect.stringContaining('#1'), `${ORIGIN}/octocat/Hello-World/pull/1`],
    [expect.stringContaining('#1'), `${ORIGIN}/octocat/Hello-World/pull/1`],
    ['7fd1a60', `${ORIGIN}/octocat/Hello-World/commit/${SHA}`],
    ['7fd1a60', `${ORIGIN}/octocat/Hello-World/commit/${SHA}`],
    ['octocat/Spoon-Knife@d0dd1f6', `${ORIGIN}/octocat/Spoon-Knife/commit/${OTHER}`],
    ['7fd1a60', `${ORIGIN}/octocat/Hello-World/commit/${SHA}`],
  ]);
  // The three code spans keep their text and link nothing.
  const code = Array.from(container.querySelectorAll('code'));
  expect(code.map((span) => span.textContent)).toEqual([
    'GH-1',
    'octocat@7fd1a60',
    `octocat/Spoon-Knife@${OTHER}`,
  ]);
  expect(code.every((span) => span.closest('a') === null)).toBe(true);
});

it('links none of them in a message: references belong to provider documents', () => {
  const { container } = render(<Markdown text={TEXT} />);
  expect(container.querySelector('a')).toBeNull();
  expect(container.textContent).toContain(`octocat@${SHA}`);
});
