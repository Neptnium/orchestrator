import { describe, expect, it } from 'vitest';
import {
  ACTIVITY_KINDS,
  type ActivityEntry,
  type EventBody,
  MAX_ACTIVITY_ENTRIES,
  SESSION_ACTIVITIES,
  SESSION_ACTIVITY_LABELS,
  sessionActivityEntries,
  type SessionEvent,
} from './index.js';

const COMMAND = '0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2e5c';
const REVIEW = '0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2e5d';
const sha = (prefix: string): string => `${prefix}${'0'.repeat(40 - prefix.length)}`;

/** Minutes after 19:00 on the day of the mockup. */
const at = (minutes: number): string =>
  new Date(Date.parse('2026-12-10T19:00:00.000Z') + minutes * 60_000).toISOString();

/**
 * Numbers event bodies from seq 1, each at its own time.
 *
 * @param bodies - Pairs of minutes after 19:00 and event body.
 * @returns Numbered events.
 */
function log(...bodies: [number, EventBody][]): SessionEvent[] {
  return bodies.map(([minutes, body], index) => ({ ...body, seq: index + 1, ts: at(minutes) }));
}

const workspaceReady: EventBody = {
  type: 'workspace.ready',
  payload: { path: '/data/workspace/cctf-2', repoUrl: null, commit: null },
};
const pushed = (
  head: string,
  commits: { sha: string; subject: string; authoredAt: string | null; replaces?: string }[],
  previous: string | null = null,
  forced = false,
): EventBody => ({
  type: 'branch.pushed',
  payload: {
    branch: 'orch/speed-trap/root',
    headCommit: head,
    previousCommit: previous,
    forced,
    commitCount: commits.length,
    commits: commits.map((commit) => ({ ...commit, replaces: commit.replaces ?? null })),
  },
});
const linked = (origin: 'agent' | 'user' | 'detected'): EventBody => ({
  type: 'pull_request.linked',
  payload: {
    commandId: COMMAND,
    requestId: null,
    origin,
    number: 95,
    title: 'feat: add Speed Trap',
    draft: false,
    headRef: 'orch/speed-trap/root',
    baseRef: 'main',
  },
});
const rows = (entries: ActivityEntry[]): [string, string | null, string][] =>
  entries.map((entry) => [entry.verb, entry.detail, entry.at]);

describe('sessionActivityEntries', () => {
  it('rebuilds the Activity section of the mockup, current state first', () => {
    const events = log(
      [0, workspaceReady],
      [
        60,
        pushed(sha('a1'), [
          { sha: sha('a1'), subject: 'feat(osint): add Speed Trap', authoredAt: at(55) },
        ]),
      ],
      [61, linked('agent')],
      [
        70,
        pushed(
          sha('b2'),
          [{ sha: sha('b2'), subject: 'docs(osint): link the watcher', authoredAt: at(69) }],
          sha('a1'),
        ),
      ],
      [
        171,
        pushed(
          sha('c3'),
          [{ sha: sha('c3'), subject: 'fix(osint): limit the speed flag', authoredAt: at(170) }],
          sha('b2'),
        ),
      ],
    );
    const session = { activity: 'idle', lastActivityAt: at(172), updatedAt: at(172) } as const;
    expect(rows(sessionActivityEntries(events, session))).toEqual([
      ['Idle', null, at(172)],
      ['Committed', 'fix(osint): limit the speed flag', at(170)],
      ['Committed', 'docs(osint): link the watcher', at(69)],
      ['Opened PR #95', null, at(61)],
      ['Committed', 'feat(osint): add Speed Trap', at(55)],
      ['Created workspace', null, at(0)],
    ]);
  });

  it('marks only the current state as current, and gives it no seq', () => {
    const entries = sessionActivityEntries(log([0, workspaceReady]), {
      activity: 'working',
      lastActivityAt: null,
      updatedAt: at(5),
    });
    expect(entries).toEqual([
      { kind: 'state', verb: 'Working', detail: null, at: at(5), seq: null, current: true },
      {
        kind: 'workspace_created',
        verb: 'Created workspace',
        detail: null,
        at: at(0),
        seq: 1,
        current: false,
      },
    ]);
  });

  it('leaves the state row out without a session, and is empty without events', () => {
    expect(sessionActivityEntries([])).toEqual([]);
    expect(sessionActivityEntries(log([0, workspaceReady])).map((entry) => entry.kind)).toEqual([
      'workspace_created',
    ]);
  });

  it('labels every activity state', () => {
    expect(Object.keys(SESSION_ACTIVITY_LABELS).sort()).toEqual([...SESSION_ACTIVITIES].sort());
    for (const activity of SESSION_ACTIVITIES) {
      const [first] = sessionActivityEntries([], {
        activity,
        lastActivityAt: at(1),
        updatedAt: at(0),
      });
      expect(first).toMatchObject({ kind: 'state', verb: SESSION_ACTIVITY_LABELS[activity] });
    }
    expect(SESSION_ACTIVITY_LABELS.needs_input).toBe('Needs your input');
  });

  it('shows the workspace once, even after a restart prepared it again', () => {
    const entries = sessionActivityEntries(log([0, workspaceReady], [30, workspaceReady]));
    expect(rows(entries)).toEqual([['Created workspace', null, at(0)]]);
  });

  it('shows the branch', () => {
    const entries = sessionActivityEntries(
      log([
        1,
        {
          type: 'branch.created',
          payload: { branch: 'orch/speed-trap/root', baseBranch: 'main', baseCommit: sha('a1') },
        },
      ]),
    );
    expect(entries).toEqual([
      {
        kind: 'branch_created',
        verb: 'Created branch',
        detail: 'orch/speed-trap/root',
        at: at(1),
        seq: 1,
        current: false,
      },
    ]);
  });

  it('lists every commit of a push, newest first', () => {
    const entries = sessionActivityEntries(
      log([
        10,
        pushed(sha('b2'), [
          { sha: sha('b2'), subject: 'second', authoredAt: at(8) },
          { sha: sha('a1'), subject: 'first', authoredAt: at(4) },
        ]),
      ]),
    );
    expect(rows(entries)).toEqual([
      ['Committed', 'second', at(8)],
      ['Committed', 'first', at(4)],
    ]);
    expect(entries.every((entry) => entry.kind === 'committed' && entry.seq === 1)).toBe(true);
  });

  it('uses the push time for a commit without date, or dated after the push', () => {
    const entries = sessionActivityEntries(
      log([
        10,
        pushed(sha('b2'), [
          { sha: sha('b2'), subject: 'from the future', authoredAt: at(500) },
          { sha: sha('a1'), subject: 'undated', authoredAt: null },
        ]),
      ]),
    );
    expect(rows(entries)).toEqual([
      ['Committed', 'from the future', at(10)],
      ['Committed', 'undated', at(10)],
    ]);
  });

  it('shows the short id of a commit without subject', () => {
    const entries = sessionActivityEntries(
      log([10, pushed(sha('065ae1e'), [{ sha: sha('065ae1e'), subject: '', authoredAt: null }])]),
    );
    expect(entries[0]?.detail).toBe('065ae1e');
  });

  it('lists a commit once when a forced push says it rewrote it', () => {
    const first = { sha: sha('a1'), subject: 'feat: x', authoredAt: at(4) };
    const rebased = { ...first, sha: sha('d4'), replaces: sha('a1') };
    const entries = sessionActivityEntries(
      log(
        [10, pushed(sha('a1'), [first])],
        [20, pushed(sha('a1'), [first])],
        [30, pushed(sha('d4'), [rebased], sha('a1'), true)],
        [40, pushed(sha('d4'), [rebased], sha('d4'))],
      ),
    );
    expect(rows(entries)).toEqual([['Committed', 'feat: x', at(4)]]);
  });

  describe('commits that only look alike (review of PR 27)', () => {
    const fix = (id: string, replaces?: string) => ({
      sha: sha(id),
      subject: 'fix tests',
      authoredAt: at(4),
      ...(replaces === undefined ? {} : { replaces: sha(replaces) }),
    });

    it('keeps two commits of one ordinary push with the same subject and author date', () => {
      const entries = sessionActivityEntries(log([10, pushed(sha('b2'), [fix('b2'), fix('a1')])]));
      expect(rows(entries)).toEqual([
        ['Committed', 'fix tests', at(4)],
        ['Committed', 'fix tests', at(4)],
      ]);
    });

    it('keeps such commits of two ordinary pushes', () => {
      const entries = sessionActivityEntries(
        log([10, pushed(sha('a1'), [fix('a1')])], [20, pushed(sha('b2'), [fix('b2')], sha('a1'))]),
      );
      expect(entries.map((entry) => entry.seq)).toEqual([2, 1]);
    });

    it('keeps two new commits of a forced push that only resemble each other', () => {
      const entries = sessionActivityEntries(
        log([10, pushed(sha('b2'), [fix('b2'), fix('a1')], sha('ff'), true)]),
      );
      expect(entries).toHaveLength(2);
    });

    it('keeps a new commit of a forced push that resembles a commit still in the history', () => {
      // A then B were pushed, then the branch is forced to A then C. C is another
      // change that has the subject and the author date of A, and A was not rewritten.
      const entries = sessionActivityEntries(
        log(
          [
            10,
            pushed(sha('b2'), [
              { sha: sha('b2'), subject: 'second', authoredAt: at(6) },
              fix('a1'),
            ]),
          ],
          [20, pushed(sha('c3'), [fix('c3')], sha('b2'), true)],
        ),
      );
      expect(entries.map((entry) => [entry.detail, entry.seq])).toEqual([
        ['second', 1],
        ['fix tests', 2],
        ['fix tests', 1],
      ]);
    });

    it('keeps a commit of a forced push that looks like a listed one and replaces nothing', () => {
      const entries = sessionActivityEntries(
        log(
          [10, pushed(sha('a1'), [fix('a1')])],
          [20, pushed(sha('d4'), [fix('d4')], sha('a1'), true)],
        ),
      );
      expect(entries.map((entry) => entry.seq)).toEqual([2, 1]);
    });

    it('leaves out exactly the commits a forced push says it rewrote', () => {
      const entries = sessionActivityEntries(
        log(
          [10, pushed(sha('b2'), [fix('b2'), fix('a1')])],
          // A rebase rewrote both, and added a third commit that looks the same.
          [20, pushed(sha('e5'), [fix('e5'), fix('d4', 'b2'), fix('c3', 'a1')], sha('b2'), true)],
        ),
      );
      expect(entries.map((entry) => entry.seq)).toEqual([2, 1, 1]);
    });

    it('lists a commit once through repeated forced pushes that rewrite it', () => {
      const entries = sessionActivityEntries(
        log(
          [10, pushed(sha('a1'), [fix('a1')])],
          [20, pushed(sha('d4'), [fix('d4', 'a1')], sha('a1'), true)],
          [30, pushed(sha('d4'), [fix('d4')], sha('d4'))],
          [40, pushed(sha('e5'), [fix('e5', 'd4')], sha('d4'), true)],
        ),
      );
      expect(rows(entries)).toEqual([['Committed', 'fix tests', at(4)]]);
      expect(entries[0]?.seq).toBe(1);
    });

    it('shows the latest message of a commit that a forced push reworded', () => {
      const first = pushed(sha('a1'), [{ sha: sha('a1'), subject: 'wip', authoredAt: at(4) }]);
      const reworded = pushed(
        sha('d4'),
        [
          {
            sha: sha('d4'),
            subject: 'feat: add the speed flag',
            authoredAt: at(4),
            replaces: sha('a1'),
          },
        ],
        sha('a1'),
        true,
      );
      const emptied = pushed(
        sha('e5'),
        [{ sha: sha('e5'), subject: '', authoredAt: at(4), replaces: sha('d4') }],
        sha('d4'),
        true,
      );
      const details = (...pushes: [number, EventBody][]) =>
        sessionActivityEntries(log(...pushes)).map((entry) => [entry.detail, entry.at, entry.seq]);
      expect(details([10, first], [20, reworded])).toEqual([
        ['feat: add the speed flag', at(4), 1],
      ]);
      expect(details([10, first], [20, reworded], [30, emptied])).toEqual([
        [sha('e5').slice(0, 7), at(4), 1],
      ]);
    });

    it('lists a commit that replaces one it never listed', () => {
      const entries = sessionActivityEntries(
        log([10, pushed(sha('d4'), [fix('d4', 'a1')], sha('a1'), true)]),
      );
      expect(entries).toHaveLength(1);
    });

    it('does not match an undated commit by its subject, forced or not', () => {
      const undated = (id: string) => ({ sha: sha(id), subject: 'wip', authoredAt: null });
      const entries = sessionActivityEntries(
        log(
          [10, pushed(sha('a1'), [undated('a1')])],
          [20, pushed(sha('d4'), [undated('d4')], sha('a1'), true)],
        ),
      );
      expect(entries).toHaveLength(2);
    });
  });

  it('keeps two undated commits with the same subject apart', () => {
    const entries = sessionActivityEntries(
      log([
        10,
        pushed(sha('b2'), [
          { sha: sha('b2'), subject: 'wip', authoredAt: null },
          { sha: sha('a1'), subject: 'wip', authoredAt: null },
        ]),
      ]),
    );
    expect(entries).toHaveLength(2);
  });

  it('tells an opened pull request from one found on the git host', () => {
    expect(sessionActivityEntries(log([1, linked('user')]))[0]).toMatchObject({
      kind: 'pull_request_opened',
      verb: 'Opened PR #95',
    });
    expect(sessionActivityEntries(log([1, linked('detected')]))[0]).toMatchObject({
      kind: 'pull_request_linked',
      verb: 'Linked PR #95',
      detail: null,
    });
  });

  it('shows the prompts the server sent by itself, and not the user ones', () => {
    const prompt = (source?: object): EventBody =>
      ({
        type: 'user.message',
        payload: { commandId: COMMAND, text: 'p', ...(source === undefined ? {} : { source }) },
      }) as EventBody;
    const entries = sessionActivityEntries(
      log(
        [1, prompt()],
        [
          2,
          prompt({
            kind: 'ci_failure',
            pullRequestNumber: 90,
            headCommit: sha('a1'),
            attempt: 1,
            checks: ['build', 'test'],
          }),
        ],
        [3, prompt({ kind: 'merge_conflict', pullRequestNumber: 90, baseRef: 'main', attempt: 1 })],
        [
          4,
          prompt({
            kind: 'review_comments',
            pullRequestNumber: 95,
            origin: 'built_in',
            reviewId: REVIEW,
            commentCount: 1,
          }),
        ],
        [
          5,
          prompt({
            kind: 'ci_failure',
            pullRequestNumber: 90,
            headCommit: sha('a1'),
            attempt: 2,
            checks: [],
          }),
        ],
      ),
    );
    expect(entries.map((entry) => [entry.kind, entry.verb, entry.detail])).toEqual([
      ['auto_fix', 'Fixing CI failures', null],
      ['auto_fix', 'Addressing review', '1 comment'],
      ['auto_fix', 'Resolving conflicts', 'main'],
      ['auto_fix', 'Fixing CI failures', 'build, test'],
    ]);
  });

  it('shows a review in the reviewer session', () => {
    const entries = sessionActivityEntries(
      log(
        [
          1,
          {
            type: 'user.message',
            payload: {
              commandId: COMMAND,
              text: 'Review PR #94',
              source: {
                kind: 'review_request',
                reviewId: REVIEW,
                pullRequestNumber: 94,
                headCommit: sha('a1'),
              },
            },
          },
        ],
        [
          9,
          {
            type: 'review.submitted',
            payload: {
              reviewId: REVIEW,
              turnId: 't1',
              verdict: 'changes_requested',
              summary: 's',
              comments: [
                { path: 'a.md', line: 1, body: 'b', severity: 'blocking' },
                { path: 'b.md', line: null, body: 'b', severity: 'nit' },
              ],
            },
          },
        ],
      ),
    );
    expect(entries.map((entry) => [entry.kind, entry.verb, entry.detail])).toEqual([
      ['review_submitted', 'Requested changes', '2 comments'],
      ['review_started', 'Reviewing PR #94', null],
    ]);
    const approved = sessionActivityEntries(
      log([
        1,
        {
          type: 'review.submitted',
          payload: {
            reviewId: REVIEW,
            turnId: 't1',
            verdict: 'approved',
            summary: '',
            comments: [],
          },
        },
      ]),
    );
    expect(approved[0]).toMatchObject({ verb: 'Approved', detail: null });
  });

  it('orders rows of the same time by seq, newest first', () => {
    const entries = sessionActivityEntries(log([5, workspaceReady], [5, linked('agent')]));
    expect(entries.map((entry) => entry.seq)).toEqual([2, 1]);
  });

  it('returns at most the limit, the current state included', () => {
    const events = log(
      ...Array.from({ length: 60 }, (_item, index): [number, EventBody] => [
        index,
        linked('agent'),
      ]),
    );
    const session = { activity: 'idle', lastActivityAt: at(60), updatedAt: at(60) } as const;
    const entries = sessionActivityEntries(events, session);
    expect(entries).toHaveLength(MAX_ACTIVITY_ENTRIES);
    expect(entries[0]?.kind).toBe('state');
    expect(entries[1]?.seq).toBe(60);
    expect(sessionActivityEntries(events, session, 3)).toHaveLength(3);
    expect(sessionActivityEntries(events, session, 0)).toEqual([]);
    expect(sessionActivityEntries(events, session, -1)).toEqual([]);
  });

  it('ignores the events that are not activity', () => {
    const entries = sessionActivityEntries(
      log(
        [0, { type: 'turn.started', payload: { turnId: 't1' } }],
        [1, { type: 'assistant.delta', payload: { turnId: 't1', messageId: 'm', text: 'hi' } }],
        [
          2,
          {
            type: 'pull_request.requested',
            payload: {
              requestId: 'pr-1',
              turnId: 't1',
              toolCallId: null,
              title: 't',
              body: '',
              draft: false,
            },
          },
        ],
        [
          3,
          {
            type: 'pull_request.failed',
            payload: { commandId: COMMAND, requestId: 'pr-1', code: 'no_branch', message: 'm' },
          },
        ],
      ),
    );
    expect(entries).toEqual([]);
    expect(ACTIVITY_KINDS).toContain('committed');
  });
});
