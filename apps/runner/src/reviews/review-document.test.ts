import {
  MAX_REVIEW_COMMENT_LENGTH,
  MAX_REVIEW_COMMENTS,
  MAX_REVIEW_SUMMARY_LENGTH,
  parseEventPayload,
} from '@app/protocol';
import { describe, expect, it } from 'vitest';
import { SUBMIT_REVIEW_USAGE } from '../tools/submit-review.js';
import { parseReviewDocument } from './review-document.js';

describe('parseReviewDocument', () => {
  it('accepts a review, filling an omitted summary, comment list and line', () => {
    const parsed = parseReviewDocument(
      JSON.stringify({
        verdict: 'changes_requested',
        comments: [{ path: 'src/a.ts', severity: 'suggestion', body: 'Rename.' }],
      }),
    );
    expect(parsed).toEqual({
      ok: true,
      review: {
        verdict: 'changes_requested',
        summary: '',
        comments: [{ path: 'src/a.ts', line: null, severity: 'suggestion', body: 'Rename.' }],
      },
    });
    // What the runner writes is a valid event.
    if (parsed.ok) {
      expect(() =>
        parseEventPayload('review.submitted', {
          reviewId: '0b6f1c1e-5d2a-4c3b-9a8e-7f6d5c4b3a21',
          turnId: 'turn-1',
          ...parsed.review,
        }),
      ).not.toThrow();
    }
    expect(parseReviewDocument('{"verdict": "approved"}')).toEqual({
      ok: true,
      review: { verdict: 'approved', summary: '', comments: [] },
    });
  });

  it.each([
    ['[1, 2]', /review: Invalid input/],
    [
      '{"verdict": "approved", "comments": [{"path": "a", "severity": "nit", "body": "x", "level": 1}]}',
      /comments\[0\]: Unrecognized key: "level"/,
    ],
    [
      '{"verdict": "approved", "comments": [{"path": "/etc/passwd", "severity": "nit", "body": "x"}]}',
      /comments\[0\]\.path: Invalid workspace path/,
    ],
    [
      `{"verdict": "approved", "comments": [{"path": "a", "severity": "nit", "body": "${'x'.repeat(MAX_REVIEW_COMMENT_LENGTH + 1)}"}]}`,
      /comments\[0\]\.body: Too big/,
    ],
    [
      '{"verdict": "approved", "comments": [{"path": "a", "line": 1.5, "severity": "nit", "body": "x"}]}',
      /comments\[0\]\.line:/,
    ],
  ])('refuses %#', (text, message) => {
    const parsed = parseReviewDocument(text);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.problems.join('\n')).toMatch(message);
  });
});

describe('submit_review --help', () => {
  it('states the protocol limits and an example that parses', () => {
    expect(SUBMIT_REVIEW_USAGE).toContain(
      `summary ${String(MAX_REVIEW_SUMMARY_LENGTH)} characters`,
    );
    expect(SUBMIT_REVIEW_USAGE).toContain(`most ${String(MAX_REVIEW_COMMENTS)} comments`);
    expect(SUBMIT_REVIEW_USAGE).toContain(`body ${String(MAX_REVIEW_COMMENT_LENGTH)} characters`);
    const example = /<<'EOF'\n([\s\S]*?)\n {2}EOF/.exec(SUBMIT_REVIEW_USAGE)?.[1];
    expect(example).toBeDefined();
    expect(parseReviewDocument(example ?? '').ok).toBe(true);
  });
});
