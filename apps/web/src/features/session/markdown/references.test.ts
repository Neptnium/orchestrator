import { describe, expect, it } from 'vitest';
import { documentReferences, type DocumentRepository } from './references';

const GITHUB: DocumentRepository = {
  provider: 'github',
  origin: 'https://github.com',
  path: 'octocat/Hello-World',
};
const GITLAB: DocumentRepository = {
  provider: 'gitlab',
  origin: 'https://gitlab.com',
  path: 'group/sub/project',
};
const COMMIT =
  'https://github.com/octocat/Hello-World/commit/7fd1a60b01f91b314f59955a4e4d4e80d8edf11d';

const resolved = documentReferences(GITHUB, {
  images: [],
  links: [
    { text: '#1', url: 'https://github.com/octocat/Hello-World/pull/1' },
    { text: '#2', url: 'https://github.com/octocat/Hello-World/issues/2' },
    { text: 'octocat/Spoon-Knife#1', url: 'https://github.com/octocat/Spoon-Knife/issues/1' },
    { text: '@octocat', url: 'https://github.com/octocat' },
    { text: '@github/docs', url: 'https://github.com/orgs/github/teams/docs' },
    { text: '7fd1a60', url: COMMIT },
    { text: '#9', url: 'https://evil.example/octocat/Hello-World/issues/9' },
  ],
});

describe('references of a provider document', () => {
  it('links what the provider linked, to the page it resolved', () => {
    expect(resolved?.find('Fixes #1 and #2, see octocat/Spoon-Knife#1.')).toEqual([
      'Fixes ',
      { text: '#1', url: 'https://github.com/octocat/Hello-World/pull/1', kind: 'document' },
      ' and ',
      { text: '#2', url: 'https://github.com/octocat/Hello-World/issues/2', kind: 'document' },
      ', see ',
      {
        text: 'octocat/Spoon-Knife#1',
        url: 'https://github.com/octocat/Spoon-Knife/issues/1',
        kind: 'document',
      },
      '.',
    ]);
  });

  it('knows the full form of its own repository, whatever its case', () => {
    expect(resolved?.find('OctoCat/hello-world#1')).toEqual([
      {
        text: 'OctoCat/hello-world#1',
        url: 'https://github.com/octocat/Hello-World/pull/1',
        kind: 'document',
      },
    ]);
  });

  it('leaves a number the provider did not link, and anything from another origin', () => {
    expect(resolved?.find('Step #3 of #99999999, and #9')).toBeNull();
  });

  it('links mentions and commits the provider knows, by login and by the start of the SHA', () => {
    expect(resolved?.find('@octocat and @github/docs fixed it in 7fd1a60b01 (7fd1a60).')).toEqual([
      { text: '@octocat', url: 'https://github.com/octocat', kind: 'mention' },
      ' and ',
      { text: '@github/docs', url: 'https://github.com/orgs/github/teams/docs', kind: 'mention' },
      ' fixed it in ',
      { text: '7fd1a60b01', url: COMMIT, kind: 'commit', label: '7fd1a60' },
      ' (',
      { text: '7fd1a60', url: COMMIT, kind: 'commit', label: '7fd1a60' },
      ').',
    ]);
    expect(resolved?.find('@someone-else wrote 1234567 and deadbeef')).toBeNull();
  });

  it('takes a reference only where it stands alone', () => {
    for (const text of [
      'abc#1',
      'path/#1',
      'a@octocat.example',
      'mail me@octocat',
      'x7fd1a60',
      '7fd1a60z',
      '#1abc',
      '##1',
      'https://example.com/page#1',
      '@octocat/',
    ]) {
      expect(resolved?.find(text), text).toBeNull();
    }
  });

  it('opens the page the provider resolved an address to', () => {
    // Number 1 is a pull request: its issue-shaped address opens the pull request.
    expect(resolved?.page('https://github.com/octocat/Hello-World/issues/1')).toBe(
      'https://github.com/octocat/Hello-World/pull/1',
    );
    expect(resolved?.page('https://github.com/octocat/Hello-World/issues/1#issuecomment-5')).toBe(
      'https://github.com/octocat/Hello-World/issues/1#issuecomment-5',
    );
    expect(resolved?.page('https://github.com/other/repo/issues/1')).toBe(
      'https://github.com/other/repo/issues/1',
    );
    expect(resolved?.page('https://evil.example/octocat/Hello-World/issues/1')).toBe(
      'https://evil.example/octocat/Hello-World/issues/1',
    );
  });

  it('links by rule when the provider said nothing: issues on GitHub, issues and merge requests on GitLab', () => {
    const github = documentReferences(GITHUB, undefined);
    expect(
      github?.find('See #12 and octocat/Spoon-Knife#3, by @octocat in 7fd1a60, not !4'),
    ).toEqual([
      'See ',
      { text: '#12', url: 'https://github.com/octocat/Hello-World/issues/12', kind: 'document' },
      ' and ',
      {
        text: 'octocat/Spoon-Knife#3',
        url: 'https://github.com/octocat/Spoon-Knife/issues/3',
        kind: 'document',
      },
      ', by @octocat in 7fd1a60, not !4',
    ]);
    const gitlab = documentReferences(GITLAB, undefined);
    expect(gitlab?.find('Closes #12 with !34 and other/project!5')).toEqual([
      'Closes ',
      { text: '#12', url: 'https://gitlab.com/group/sub/project/-/issues/12', kind: 'document' },
      ' with ',
      {
        text: '!34',
        url: 'https://gitlab.com/group/sub/project/-/merge_requests/34',
        kind: 'document',
      },
      ' and ',
      {
        text: 'other/project!5',
        url: 'https://gitlab.com/other/project/-/merge_requests/5',
        kind: 'document',
      },
    ]);
  });

  /*
   * GitHub's own list of autolinked references ("Autolinked references and
   * URLs" in its documentation), read in the repository github/docs-like
   * example it uses: the forms it writes for an issue or pull request and
   * for a commit, with the pages its rendering resolved.
   */
  describe("GitHub's other written forms", () => {
    const SHA = 'a5c3785ed8d6a35868bc169f07e40e889087fd2e';
    const listed = documentReferences(
      { provider: 'github', origin: 'https://github.com', path: 'jlord/sheetsee.js' },
      {
        images: [],
        links: [
          { text: '#26', url: 'https://github.com/jlord/sheetsee.js/issues/26' },
          { text: 'GH-26', url: 'https://github.com/jlord/sheetsee.js/issues/26' },
          {
            text: 'github-linguist/linguist#4039',
            url: 'https://github.com/github-linguist/linguist/pull/4039',
          },
          { text: 'a5c3785', url: `https://github.com/jlord/sheetsee.js/commit/${SHA}` },
          // A fork's commit, as `user@SHA`, and another repository's, as `owner/repo@SHA`.
          {
            text: 'octocat@1b2c3d4',
            url: 'https://github.com/octocat/sheetsee.js/commit/1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e',
          },
          {
            text: 'github-linguist/linguist@9f8e7d6',
            url: 'https://github.com/github-linguist/linguist/commit/9f8e7d6c5b4a39281706f5e4d3c2b1a09f8e7d6c',
          },
        ],
      },
    );
    const one = (text: string) => listed?.find(text)?.find((part) => typeof part !== 'string');

    it('links GH-26 like #26, whatever its case', () => {
      for (const written of ['GH-26', 'gh-26', '#26']) {
        expect(one(`See ${written}.`), written).toEqual({
          text: written,
          url: 'https://github.com/jlord/sheetsee.js/issues/26',
          kind: 'document',
        });
      }
      // A number GitHub did not link, and what only looks like the form.
      expect(listed?.find('GH-27, GH-, GH-x, XGH-26, GH-26x and LGH-26')).toBeNull();
    });

    it('links a commit by its SHA, by user@SHA and by owner/repo@SHA, keeping the qualifier', () => {
      expect(one(`Fixed in ${SHA}.`)).toEqual({
        text: SHA,
        url: `https://github.com/jlord/sheetsee.js/commit/${SHA}`,
        kind: 'commit',
        label: 'a5c3785',
      });
      // The repository's own owner, or its own full name: its own commit.
      for (const written of [`jlord@${SHA}`, `jlord/sheetsee.js@${SHA}`, 'jlord@a5c3785']) {
        expect(one(`Fixed in ${written}.`), written).toEqual({
          text: written,
          url: `https://github.com/jlord/sheetsee.js/commit/${SHA}`,
          kind: 'commit',
          label: 'a5c3785',
        });
      }
      expect(one('From octocat@1b2c3d4e5f60 upstream')).toEqual({
        text: 'octocat@1b2c3d4e5f60',
        url: 'https://github.com/octocat/sheetsee.js/commit/1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e',
        kind: 'commit',
        label: 'octocat@1b2c3d4',
      });
      expect(one('See github-linguist/linguist@9f8e7d6c5b4a')).toEqual({
        text: 'github-linguist/linguist@9f8e7d6c5b4a',
        url: 'https://github.com/github-linguist/linguist/commit/9f8e7d6c5b4a39281706f5e4d3c2b1a09f8e7d6c',
        kind: 'commit',
        label: 'github-linguist/linguist@9f8e7d6',
      });
    });

    it('never moves a commit to another repository: the qualifier chooses', () => {
      // The fork's commit is not the repository's own, and the reverse.
      expect(listed?.find('1b2c3d4e5f60 and 9f8e7d6c5b4a alone')).toBeNull();
      expect(listed?.find(`octocat@${SHA} and github-linguist/linguist@${SHA}`)).toBeNull();
      expect(listed?.find('someone@1b2c3d4 and other/repo@9f8e7d6')).toBeNull();
      // An address that only looks like user@SHA, and a mention before a SHA.
      expect(listed?.find('mail jlord@a5c3785.example.org or @jlord a5c3785x')).toBeNull();
    });

    it("links none of these forms without the provider's rendering, except by the issue rule", () => {
      const ruled = documentReferences(
        { provider: 'github', origin: 'https://github.com', path: 'jlord/sheetsee.js' },
        undefined,
      );
      expect(ruled?.find(`GH-26, jlord@${SHA} and jlord/sheetsee.js@${SHA}`)).toEqual([
        { text: 'GH-26', url: 'https://github.com/jlord/sheetsee.js/issues/26', kind: 'document' },
        `, jlord@${SHA} and jlord/sheetsee.js@${SHA}`,
      ]);
      // Not a form of GitLab.
      expect(documentReferences(GITLAB, undefined)?.find('GH-26')).toBeNull();
    });
  });

  it('finds nothing without a repository (a tracker that is not a git host)', () => {
    expect(documentReferences(null, undefined)).toBeNull();
  });

  it('stays linear on a text made to look like references', () => {
    const started = performance.now();
    resolved?.find(`${'a/'.repeat(20_000)}#`);
    resolved?.find('#'.repeat(50_000));
    resolved?.find('@a-'.repeat(20_000));
    expect(performance.now() - started).toBeLessThan(1500);
  });
});
