// @vitest-environment jsdom
import {
  type IssueReference,
  MAX_ISSUE_REFERENCE_LOOKUPS,
  type SessionIssueDocument,
} from '@app/protocol';
import { act } from 'react';
import { afterEach, expect, it } from 'vitest';
import { renderApp, waitFor } from '../../../../test/app';
import { cleanup } from '../../../../test/dom';
import { sampleIssue } from '../../../../test/fixtures/v2/session/documents/data';
import { json } from '../../../../test/fixtures/v2/responses';
import { fixtureSessionPath } from '../../../../test/fixtures/v2/shared/sessions';
import { MAX_EAGER_REFERENCES } from '../markdown/render';

afterEach(() => {
  cleanup();
  localStorage.clear();
});

const REPOSITORY = 'https://git.example.com/you/cctf-2';
const NUMBERS = Array.from({ length: 100 }, (_, index) => 101 + index);
const link = (number: number) => ({
  text: `#${String(number)}`,
  url: `${REPOSITORY}/issues/${String(number)}`,
});

/**
 * An issue that indexes a hundred others, each one a reference GitHub
 * resolved: eighty in its body, twenty more in a comment.
 */
const index: SessionIssueDocument = {
  ...sampleIssue,
  body: NUMBERS.slice(0, 80)
    .map((number) => `- #${String(number)}`)
    .join('\n'),
  rendered: { images: [], links: NUMBERS.slice(0, 80).map(link) },
  comments: [
    {
      id: '9201',
      author: 'lutin-en-chef',
      body: NUMBERS.slice(80)
        .map((number) => `#${String(number)}`)
        .join(' '),
      rendered: { images: [], links: NUMBERS.slice(80).map(link) },
      createdAt: sampleIssue.readAt,
    },
  ],
  commentCount: 1,
};

it('resolves the chips of a document with a hundred references in one capped request, and never reads an issue whole for a chip', async () => {
  const lookups: string[][] = [];
  const wholeReads: string[] = [];
  await renderApp({
    route: `${fixtureSessionPath('christmas-bauble')}/issues/41`,
    respond: ({ pathname, searchParams }) => {
      if (/^\/api\/sessions\/[^/]+\/issue$/.test(pathname)) {
        const ref = searchParams.get('ref');
        if (ref === null) return json(200, index);
        // The body, its rendering and its comments: several provider requests.
        wholeReads.push(ref);
        return json(404, { message: 'Issue not found' });
      }
      if (!/^\/api\/sessions\/[^/]+\/issues\/lookup$/.test(pathname)) return undefined;
      const refs = searchParams.getAll('ref');
      lookups.push(refs);
      return json(
        200,
        refs.map((ref): IssueReference => ({
          id: `${ref}:9${ref}`,
          key: `#${ref}`,
          title: `Referenced issue ${ref}`,
          url: `${REPOSITORY}/issues/${ref}`,
          status: 'open',
          provider: 'github',
        })),
      );
    },
  });
  const chip = (number: number) =>
    document.querySelector<HTMLAnchorElement>(
      `article a[href="${REPOSITORY}/issues/${String(number)}"]`,
    );
  // Every reference is a chip at once, resolved or not.
  await waitFor(() => chip(200));
  await waitFor(() => chip(101)?.textContent.includes('Referenced issue 101'));
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
  });

  // One request for the whole document, body and comment together, capped.
  expect(MAX_EAGER_REFERENCES).toBe(MAX_ISSUE_REFERENCE_LOOKUPS);
  expect(lookups).toHaveLength(1);
  expect(lookups[0]).toEqual(NUMBERS.slice(0, MAX_EAGER_REFERENCES).map(String));
  expect(wholeReads).toEqual([]);
  // Within the bound: state and title. Past it: what the text itself says.
  expect(chip(101 + MAX_EAGER_REFERENCES - 1)?.textContent).toContain('Referenced issue');
  for (const beyond of [101 + MAX_EAGER_REFERENCES, 180, 181, 200]) {
    expect(chip(beyond)?.textContent, String(beyond)).toBe(`#${String(beyond)}you/cctf-2`);
  }

  // Pointing at one past the bound (or giving it focus) resolves it, for its preview.
  act(() => {
    chip(200)?.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
  });
  await waitFor(() => lookups.length === 2);
  expect(lookups[1]).toEqual(['200']);
  // The chip in the text does not change under the pointer.
  expect(chip(200)?.textContent).toBe('#200you/cctf-2');
  expect(wholeReads).toEqual([]);
});
