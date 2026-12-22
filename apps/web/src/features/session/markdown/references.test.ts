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
const COMMIT = 'https://github.com/octocat/Hello-World/commit/7fd1a60b01f91b314f59955a4e4d4e80d8edf11d';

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
      { text: '7fd1a60b01', url: COMMIT, kind: 'commit' },
      ' (',
      { text: '7fd1a60', url: COMMIT, kind: 'commit' },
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
    expect(github?.find('See #12 and octocat/Spoon-Knife#3, by @octocat in 7fd1a60, not !4')).toEqual(
      [
        'See ',
        { text: '#12', url: 'https://github.com/octocat/Hello-World/issues/12', kind: 'document' },
        ' and ',
        {
          text: 'octocat/Spoon-Knife#3',
          url: 'https://github.com/octocat/Spoon-Knife/issues/3',
          kind: 'document',
        },
        ', by @octocat in 7fd1a60, not !4',
      ],
    );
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
