import {
  MAX_REVIEW_COMMENT_LENGTH,
  MAX_REVIEW_COMMENTS,
  MAX_REVIEW_SUMMARY_LENGTH,
  MAX_WORKSPACE_PATH_LENGTH,
  parseEventPayload,
} from '@app/protocol';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { SUBMIT_REVIEW_USAGE } from '../tools/submit-review.js';
import { MAX_REVIEW_DOCUMENT_BYTES } from '../tools/tool-protocol.js';
import { checkCommentLocations, parseReviewDocument } from './review-document.js';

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

describe('the submission budget', () => {
  it('covers the largest valid review with the most JSON escaping', () => {
    const units =
      MAX_REVIEW_SUMMARY_LENGTH +
      MAX_REVIEW_COMMENTS * (MAX_REVIEW_COMMENT_LENGTH + MAX_WORKSPACE_PATH_LENGTH);
    expect(MAX_REVIEW_DOCUMENT_BYTES).toBe(6 * units + 512 * 1024);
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

describe('checkCommentLocations', () => {
  it('matches exact paths: names with spaces or a newline are found, a missing path that looks like git output is not', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'orch-review-paths-'));
    const git = (...args: string[]) =>
      promisify(execFile)('git', args, {
        cwd: dir,
        env: {
          ...process.env,
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_AUTHOR_NAME: 'T',
          GIT_AUTHOR_EMAIL: 't@example.invalid',
          GIT_COMMITTER_NAME: 'T',
          GIT_COMMITTER_EMAIL: 't@example.invalid',
        },
      });
    try {
      await git('init', '--quiet');
      await writeFile(join(dir, 'two words.txt'), 'one\ntwo\n');
      await writeFile(join(dir, 'new\nline.txt'), 'only\n');
      await git('add', '--all');
      await git('commit', '--quiet', '-m', 'Files');
      const commit = (await git('rev-parse', 'HEAD')).stdout.trim();
      const comment = (path: string, line: number | null) =>
        ({ path, line, severity: 'nit', body: 'x' }) as const;
      const problems = await checkCommentLocations(dir, commit, [
        comment('x blob y', null),
        comment('two words.txt', 2),
        comment('new\nline.txt', 1),
        comment('missing', null),
        comment('two words.txt', 3),
      ]);
      const short = commit.slice(0, 12);
      expect(problems).toEqual([
        `comments[0].path: x blob y is not a file of the reviewed commit ${short}`,
        `comments[3].path: missing is not a file of the reviewed commit ${short}`,
        `comments[4].line: two words.txt has 2 lines in ${short}, not 3`,
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('checks lines of a file larger than git output the runner buffers, without reading it whole', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'orch-review-big-'));
    const git = (...args: string[]) =>
      promisify(execFile)('git', args, {
        cwd: dir,
        env: {
          ...process.env,
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_AUTHOR_NAME: 'T',
          GIT_AUTHOR_EMAIL: 't@example.invalid',
          GIT_COMMITTER_NAME: 'T',
          GIT_COMMITTER_EMAIL: 't@example.invalid',
        },
      });
    try {
      await git('init', '--quiet');
      // 17 MiB of 8-byte lines: 2,228,224 lines.
      const lines = (17 * 1024 * 1024) / 8;
      await writeFile(join(dir, 'big.txt'), 'xxxxxxx\n'.repeat(lines));
      await git('add', 'big.txt');
      await git('commit', '--quiet', '-m', 'Big');
      const commit = (await git('rev-parse', 'HEAD')).stdout.trim();
      const comment = (line: number) =>
        ({ path: 'big.txt', line, severity: 'nit', body: 'x' }) as const;
      expect(await checkCommentLocations(dir, commit, [comment(1), comment(lines)])).toEqual([]);
      expect(await checkCommentLocations(dir, commit, [comment(lines + 1)])).toEqual([
        `comments[0].line: big.txt has ${String(lines)} lines in ${commit.slice(0, 12)}, not ${String(lines + 1)}`,
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
