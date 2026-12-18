import { describe, expect, it } from 'vitest';
import {
  type EventPayload,
  foldSessionActivity,
  isServerEventType,
  isTerminalEventType,
  MAX_GIT_REF_LENGTH,
  MAX_PULL_REQUEST_BODY_LENGTH,
  MAX_PULL_REQUEST_ERROR_MESSAGE_LENGTH,
  MAX_PULL_REQUEST_TITLE_LENGTH,
  MAX_PUSHED_COMMITS,
  MAX_REVIEW_COMMENTS,
  MAX_REVIEW_SUMMARY_LENGTH,
  nextSessionStatus,
  parseEventPayload,
  parseRunnerMessage,
  parseServerMessage,
  parseSessionEvent,
  PROMPT_SOURCE_KINDS,
  type PromptSource,
  REDACTED,
  RUNNER_CAPABILITIES,
  SecretRedactor,
  SERVER_EVENT_TYPES,
  SESSION_STATUSES,
  type SessionEventType,
  SSE_EVENT_NAMES,
} from './index.js';

const ID = '0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2e5f';
const SESSION = '0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2e5a';
const REVIEW = '0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2e5d';
const SHA = '7fd1a60b01f91b314f59955a4e4d4e80d8edf11d';
const SHA2 = `065ae1e${'0'.repeat(33)}`;
const TS = '2026-12-10T22:00:00.000Z';

const NEW_TYPES = [
  'branch.created',
  'branch.pushed',
  'pull_request.requested',
  'pull_request.linked',
  'pull_request.failed',
  'review.submitted',
] as const satisfies readonly SessionEventType[];

const branchCreated = { branch: 'orch/elf-run/root', baseBranch: 'main', baseCommit: SHA };
const branchPushed = {
  branch: 'orch/elf-run/root',
  headCommit: SHA2,
  previousCommit: SHA,
  forced: false,
  commitCount: 2,
  commits: [
    { sha: SHA2, subject: 'fix: limit attempts', authoredAt: TS, replaces: null },
    { sha: SHA, subject: 'feat: add the challenge', authoredAt: null, replaces: null },
  ],
};
/** Commits a forced push removed from the branch. */
const OLD = `0a1b2c3${'0'.repeat(33)}`;
const OLD2 = `0d4e5f6${'0'.repeat(33)}`;
const requested = {
  requestId: 'pr-1',
  turnId: 't1',
  toolCallId: 'c4',
  title: 'Add a health check',
  body: 'Adds `GET /health`.',
  draft: false,
};
const linked = {
  commandId: ID,
  requestId: 'pr-1',
  origin: 'agent',
  number: 95,
  title: 'Add a health check',
  draft: false,
  headRef: 'orch/elf-run/root',
  baseRef: 'main',
};
const failed = {
  commandId: ID,
  requestId: 'pr-1',
  code: 'no_branch',
  message: 'The branch is not on the git host yet.',
};
const submitted = {
  reviewId: REVIEW,
  turnId: 't1',
  verdict: 'changes_requested',
  summary: 'Two things to fix.',
  comments: [
    { path: 'src/health.ts', line: 14, body: 'Handle the timeout.', severity: 'blocking' },
    { path: 'README.md', line: null, body: 'Mention the route.', severity: 'nit' },
  ],
};

describe('who writes the new events', () => {
  it('is the runner for every one of them: the server never numbers them', () => {
    for (const type of NEW_TYPES) {
      expect(isServerEventType(type)).toBe(false);
      expect(isTerminalEventType(type)).toBe(false);
    }
    expect(SERVER_EVENT_TYPES).toEqual([
      'session.continued_from',
      'session.continued_in',
      'session.created',
      'session.restarted',
      'session.history_incomplete',
      'session.recovering',
      'session.stopped',
      'session.crashed',
      'session.failed',
    ]);
  });

  it('leaves the session status as it is', () => {
    for (const type of NEW_TYPES) {
      for (const status of SESSION_STATUSES) expect(nextSessionStatus(status, type)).toBe(status);
    }
  });

  it('leaves the activity as it is', () => {
    const idle = foldSessionActivity([
      { type: 'session.ready', payload: { workdir: '/w', driver: 'fake', runnerVersion: '0' } },
      { type: 'branch.pushed', payload: parseEventPayload('branch.pushed', branchPushed) },
      { type: 'pull_request.linked', payload: parseEventPayload('pull_request.linked', linked) },
    ]);
    expect(idle).toEqual({ status: 'ready', activity: 'idle' });
  });
});

describe('branch events', () => {
  it('parse unchanged, in a stored envelope too', () => {
    expect(parseEventPayload('branch.created', branchCreated)).toEqual(branchCreated);
    expect(parseEventPayload('branch.pushed', branchPushed)).toEqual(branchPushed);
    const event = { seq: 12, type: 'branch.pushed', payload: branchPushed, ts: TS };
    expect(parseSessionEvent(event)).toEqual(event);
  });

  it('accept a branch without known base, a first push and a forced push', () => {
    expect(
      parseEventPayload('branch.created', { branch: 'b', baseBranch: null, baseCommit: null }),
    ).toEqual({ branch: 'b', baseBranch: null, baseCommit: null });
    const first = { ...branchPushed, previousCommit: null };
    expect(parseEventPayload('branch.pushed', first)).toEqual(first);
    const rewound = { ...branchPushed, forced: true, commitCount: 0, commits: [] };
    expect(parseEventPayload('branch.pushed', rewound)).toEqual(rewound);
  });

  it('count more commits than they list', () => {
    const many = { ...branchPushed, commitCount: 400 };
    expect(parseEventPayload('branch.pushed', many).commitCount).toBe(400);
  });

  it('name, in a forced push, the commits that were rewritten (review of PR 27)', () => {
    const rebased = {
      ...branchPushed,
      forced: true,
      commits: [
        { sha: SHA2, subject: 'fix: limit attempts', authoredAt: TS, replaces: OLD2 },
        { sha: SHA, subject: 'feat: add the challenge', authoredAt: null, replaces: OLD },
      ],
    };
    expect(parseEventPayload('branch.pushed', rebased)).toEqual(rebased);
    const partly = {
      ...rebased,
      commits: [rebased.commits[0], { ...rebased.commits[1], replaces: null }],
    };
    expect(parseEventPayload('branch.pushed', partly)).toEqual(partly);
  });

  it.each([
    ['a commit without the replaces field', [{ sha: SHA2, subject: 's', authoredAt: null }]],
    [
      'a replaced commit that is not a commit id',
      [{ sha: SHA2, subject: 's', authoredAt: null, replaces: 'HEAD~1' }],
    ],
    [
      'a commit that replaces itself',
      [{ sha: SHA2, subject: 's', authoredAt: null, replaces: SHA2 }],
    ],
    [
      'a commit that replaces another commit of the same push',
      [
        { sha: SHA2, subject: 's', authoredAt: null, replaces: SHA },
        { sha: SHA, subject: 's', authoredAt: null, replaces: null },
      ],
    ],
    [
      'two commits that replace the same one',
      [
        { sha: SHA2, subject: 's', authoredAt: null, replaces: OLD },
        { sha: SHA, subject: 's', authoredAt: null, replaces: OLD },
      ],
    ],
  ])('reject, in a forced push, %s', (_name, commits) => {
    expect(() =>
      parseEventPayload('branch.pushed', { ...branchPushed, forced: true, commits }),
    ).toThrow();
  });

  it('reject a replaced commit in a push that is not forced', () => {
    const commits = [{ sha: SHA2, subject: 's', authoredAt: null, replaces: OLD }];
    expect(() =>
      parseEventPayload('branch.pushed', { ...branchPushed, commitCount: 1, commits }),
    ).toThrow();
    expect(() =>
      parseEventPayload('branch.pushed', { ...branchPushed, forced: true, commits }),
    ).not.toThrow();
  });

  it.each([
    ['branch.created', 'an empty branch', { ...branchCreated, branch: '' }],
    ['branch.created', 'a missing base', { branch: 'b' }],
    ['branch.created', 'a short base commit', { ...branchCreated, baseCommit: '7fd1a60' }],
    [
      'branch.created',
      'a branch past the limit',
      { ...branchCreated, branch: 'b'.repeat(MAX_GIT_REF_LENGTH + 1) },
    ],
    ['branch.pushed', 'a head that is not a commit id', { ...branchPushed, headCommit: 'main' }],
    ['branch.pushed', 'a missing head', { ...branchPushed, headCommit: undefined }],
    ['branch.pushed', 'a missing forced flag', { ...branchPushed, forced: undefined }],
    ['branch.pushed', 'a negative count', { ...branchPushed, commitCount: -1, commits: [] }],
    ['branch.pushed', 'a count below the listed commits', { ...branchPushed, commitCount: 1 }],
    [
      'branch.pushed',
      'too many commits',
      {
        ...branchPushed,
        commitCount: 1000,
        commits: Array.from({ length: MAX_PUSHED_COMMITS + 1 }, () => branchPushed.commits[0]),
      },
    ],
  ] as const)('%s rejects %s', (type, _name, payload) => {
    expect(() => parseEventPayload(type, payload)).toThrow();
  });
});

describe('pull request events', () => {
  it('parse unchanged', () => {
    expect(parseEventPayload('pull_request.requested', requested)).toEqual(requested);
    expect(parseEventPayload('pull_request.linked', linked)).toEqual(linked);
    expect(parseEventPayload('pull_request.failed', failed)).toEqual(failed);
  });

  it('accept a request outside a tool call, and a link that answers no request', () => {
    const bare = { ...requested, turnId: null, toolCallId: null, body: '', draft: true };
    expect(parseEventPayload('pull_request.requested', bare)).toEqual(bare);
    for (const origin of ['user', 'detected']) {
      const unrequested = { ...linked, requestId: null, origin };
      expect(parseEventPayload('pull_request.linked', unrequested)).toEqual(unrequested);
    }
  });

  it('cannot name a head or a base in a request, nor a page in a link', () => {
    const parsed = parseEventPayload('pull_request.requested', {
      ...requested,
      head: 'main',
      base: 'release',
    });
    expect(parsed).toEqual(requested);
    expect(
      parseEventPayload('pull_request.linked', { ...linked, url: 'https://phishing.example/pr' }),
    ).toEqual(linked);
  });

  it.each([
    ['pull_request.requested', 'an empty title', { ...requested, title: '' }],
    [
      'pull_request.requested',
      'a title past the limit',
      { ...requested, title: 't'.repeat(MAX_PULL_REQUEST_TITLE_LENGTH + 1) },
    ],
    [
      'pull_request.requested',
      'a body past the limit',
      { ...requested, body: 'b'.repeat(MAX_PULL_REQUEST_BODY_LENGTH + 1) },
    ],
    ['pull_request.requested', 'no request id', { ...requested, requestId: '' }],
    ['pull_request.requested', 'no draft flag', { ...requested, draft: undefined }],
    ['pull_request.linked', 'a number of 0', { ...linked, number: 0 }],
    ['pull_request.linked', 'an unknown origin', { ...linked, origin: 'webhook' }],
    ['pull_request.linked', 'a command id that is not a UUID', { ...linked, commandId: 'c1' }],
    ['pull_request.linked', 'an empty head', { ...linked, headRef: '' }],
    ['pull_request.linked', 'a missing request id', { ...linked, requestId: undefined }],
    ['pull_request.failed', 'an unknown code', { ...failed, code: 'teapot' }],
    ['pull_request.failed', 'no request', { ...failed, requestId: null }],
    [
      'pull_request.failed',
      'a message past the limit',
      { ...failed, message: 'm'.repeat(MAX_PULL_REQUEST_ERROR_MESSAGE_LENGTH + 1) },
    ],
  ] as const)('%s rejects %s', (type, _name, payload) => {
    expect(() => parseEventPayload(type, payload)).toThrow();
  });
});

describe('review.submitted', () => {
  it('parses unchanged', () => {
    expect(parseEventPayload('review.submitted', submitted)).toEqual(submitted);
    const approval = { ...submitted, verdict: 'approved', summary: '', comments: [] };
    expect(parseEventPayload('review.submitted', approval)).toEqual(approval);
  });

  it.each([
    ['an approval with a blocking comment', { ...submitted, verdict: 'approved' }],
    ['an unknown verdict', { ...submitted, verdict: 'rejected' }],
    ['no review id', { ...submitted, reviewId: undefined }],
    ['no turn', { ...submitted, turnId: null }],
    [
      'a summary past the limit',
      { ...submitted, summary: 's'.repeat(MAX_REVIEW_SUMMARY_LENGTH + 1) },
    ],
    [
      'too many comments',
      {
        ...submitted,
        comments: Array.from({ length: MAX_REVIEW_COMMENTS + 1 }, () => submitted.comments[0]),
      },
    ],
    [
      'a comment on a path outside the repository',
      { ...submitted, comments: [{ ...submitted.comments[0], path: '../x' }] },
    ],
  ])('rejects %s', (_name, payload) => {
    expect(() => parseEventPayload('review.submitted', payload)).toThrow();
  });
});

describe('user.message source', () => {
  const sources: PromptSource[] = [
    { kind: 'ci_failure', pullRequestNumber: 90, headCommit: SHA, attempt: 1, checks: ['build'] },
    { kind: 'merge_conflict', pullRequestNumber: 90, baseRef: 'main', attempt: 1 },
    {
      kind: 'review_comments',
      pullRequestNumber: 95,
      origin: 'built_in',
      reviewId: REVIEW,
      commentCount: 2,
    },
    { kind: 'review_request', reviewId: REVIEW, pullRequestNumber: 94, headCommit: SHA },
    { kind: 'orchestrator', sessionId: REVIEW },
    {
      kind: 'worker_waiting',
      sessionId: REVIEW,
      title: 'speed-trap',
      reason: 'idle',
      notificationId: null,
    },
    { kind: 'worker_report', deliveryId: REVIEW },
    { kind: 'automation', automationId: REVIEW, runId: REVIEW, name: 'Nightly triage' },
  ];

  it('is optional, and parsing a prompt without it adds nothing', () => {
    const plain = { commandId: ID, text: 'hello' };
    expect(parseEventPayload('user.message', plain)).toEqual(plain);
    expect(parseEventPayload('user.message', plain)).not.toHaveProperty('source');
  });

  it('carries every kind unchanged', () => {
    expect(sources.map((source) => source.kind)).toEqual([...PROMPT_SOURCE_KINDS]);
    for (const source of sources) {
      const payload = { commandId: ID, text: 'Fix it', source };
      expect(parseEventPayload('user.message', payload)).toEqual(payload);
    }
  });

  it('rejects a source it does not know, and null', () => {
    for (const source of [{ kind: 'automation' }, { kind: 'user' }, null, 'ci_failure']) {
      expect(() =>
        parseEventPayload('user.message', { commandId: ID, text: 't', source }),
      ).toThrow();
    }
  });
});

describe('redaction of the new events', () => {
  const SECRET = 'S3CRETxy';
  const redactor = new SecretRedactor();
  redactor.add(SECRET);
  const valid = <T extends SessionEventType>(type: T, payload: unknown): EventPayload<T> => {
    const redacted = redactor.redactEventPayload(type, parseEventPayload(type, payload));
    expect(JSON.stringify(redacted)).not.toContain(SECRET);
    expect(parseEventPayload(type, redacted)).toEqual(redacted);
    return redacted;
  };

  it('replaces a secret in branch names, which stay valid', () => {
    expect(
      valid('branch.created', {
        ...branchCreated,
        branch: `orch/${SECRET}/root`,
        baseBranch: SECRET,
      }),
    ).toEqual({ ...branchCreated, branch: `orch/${REDACTED}/root`, baseBranch: REDACTED });
    expect(
      valid('pull_request.linked', { ...linked, headRef: `x/${SECRET}`, baseRef: SECRET }),
    ).toEqual({ ...linked, headRef: `x/${REDACTED}`, baseRef: REDACTED });
  });

  it('cuts a redacted branch name back to its limit', () => {
    const branch = `${'b'.repeat(MAX_GIT_REF_LENGTH - SECRET.length)}${SECRET}`;
    const redacted = valid('branch.created', { ...branchCreated, branch });
    expect(redacted.branch).toHaveLength(MAX_GIT_REF_LENGTH);
  });

  it('replaces a secret in commit subjects and keeps commit ids', () => {
    const pushed = valid('branch.pushed', {
      ...branchPushed,
      forced: true,
      commits: [{ sha: SHA2, subject: `add ${SECRET}`, authoredAt: TS, replaces: OLD }],
    });
    expect(pushed.commits).toEqual([
      { sha: SHA2, subject: `add ${REDACTED}`, authoredAt: TS, replaces: OLD },
    ]);
    expect(pushed.headCommit).toBe(SHA2);
    expect(pushed.commitCount).toBe(2);
  });

  it('keeps a commit id that contains a registered value', () => {
    const hex = new SecretRedactor();
    hex.add(SHA.slice(0, 12));
    hex.add(SHA2);
    const payload = parseEventPayload('branch.pushed', branchPushed);
    expect(hex.redactEventPayload('branch.pushed', payload)).toEqual(payload);
  });

  it('replaces a secret in the title, body and message of pull request events', () => {
    expect(
      valid('pull_request.requested', { ...requested, title: SECRET, body: `token: ${SECRET}` }),
    ).toEqual({ ...requested, title: REDACTED, body: `token: ${REDACTED}` });
    expect(valid('pull_request.linked', { ...linked, title: `${SECRET}!` }).title).toBe(
      `${REDACTED}!`,
    );
    expect(
      valid('pull_request.failed', { ...failed, message: `remote said ${SECRET}` }).message,
    ).toBe(`remote said ${REDACTED}`);
  });

  it('cuts a redacted title back to its limit', () => {
    const title = `${'t'.repeat(MAX_PULL_REQUEST_TITLE_LENGTH - SECRET.length)}${SECRET}`;
    expect(valid('pull_request.requested', { ...requested, title }).title).toHaveLength(
      MAX_PULL_REQUEST_TITLE_LENGTH,
    );
  });

  it('replaces a secret in a review, and leaves out a comment whose path holds one', () => {
    const redacted = valid('review.submitted', {
      ...submitted,
      summary: `Found ${SECRET} in the code.`,
      comments: [
        { path: 'src/health.ts', line: 14, body: `Remove ${SECRET}.`, severity: 'blocking' },
        { path: `leak/${SECRET}.txt`, line: 1, body: 'Delete this file.', severity: 'blocking' },
      ],
    });
    expect(redacted.summary).toBe(`Found ${REDACTED} in the code.`);
    expect(redacted.comments).toEqual([
      { path: 'src/health.ts', line: 14, body: `Remove ${REDACTED}.`, severity: 'blocking' },
    ]);
  });

  it('keeps an approval valid when every comment is left out', () => {
    const redacted = valid('review.submitted', {
      ...submitted,
      verdict: 'approved',
      comments: [{ path: `${SECRET}.md`, line: null, body: 'Fine.', severity: 'nit' }],
    });
    expect(redacted).toMatchObject({ verdict: 'approved', comments: [] });
  });

  it('redacts a prompt source by its own shape: names of checks, never its kind or ids', () => {
    const kinds = new SecretRedactor();
    for (const value of [...PROMPT_SOURCE_KINDS, 'built_in', REVIEW, SHA, SECRET]) kinds.add(value);
    const source = {
      kind: 'ci_failure',
      pullRequestNumber: 90,
      headCommit: SHA,
      attempt: 1,
      checks: [`deploy ${SECRET}`, 'ci_failure'],
    };
    const payload = parseEventPayload('user.message', {
      commandId: ID,
      text: `Fix ${SECRET}`,
      source,
    });
    const redacted = kinds.redactEventPayload('user.message', payload);
    expect(redacted).toEqual({
      commandId: ID,
      text: `Fix ${REDACTED}`,
      source: { ...source, checks: [`deploy ${REDACTED}`, REDACTED] },
    });
    expect(parseEventPayload('user.message', redacted)).toEqual(redacted);
    for (const other of [
      { kind: 'merge_conflict', pullRequestNumber: 90, baseRef: `release/${SECRET}`, attempt: 3 },
      {
        kind: 'review_comments',
        pullRequestNumber: 95,
        origin: 'built_in',
        reviewId: REVIEW,
        commentCount: 2,
      },
      { kind: 'review_request', reviewId: REVIEW, pullRequestNumber: 94, headCommit: SHA },
    ]) {
      const message = parseEventPayload('user.message', {
        commandId: ID,
        text: 't',
        source: other,
      });
      const clean = kinds.redactEventPayload('user.message', message);
      expect(JSON.stringify(clean)).not.toContain(SECRET);
      expect(clean.source).toMatchObject({
        kind: other.kind,
        pullRequestNumber: other.pullRequestNumber,
      });
      expect(parseEventPayload('user.message', clean)).toEqual(clean);
    }
  });

  it('redacts a credential an agent printed, in any text of the new events', () => {
    // A made-up value in the shape of a git credential; not a credential.
    const token = 'synthetic-installation-token-0001';
    const tokens = new SecretRedactor();
    tokens.add(token);
    const remote = `https://x-access-token:${token}@github.com/example/cctf-2.git`;
    const cases: [SessionEventType, unknown][] = [
      ['branch.created', { ...branchCreated, branch: remote }],
      [
        'branch.pushed',
        {
          ...branchPushed,
          commits: [{ sha: SHA, subject: remote, authoredAt: null, replaces: null }],
        },
      ],
      ['pull_request.requested', { ...requested, body: `git remote -v\norigin ${remote}` }],
      ['pull_request.linked', { ...linked, title: remote.slice(0, 200) }],
      ['pull_request.failed', { ...failed, message: `fatal: unable to access '${remote}'` }],
      ['review.submitted', { ...submitted, summary: remote }],
      ['user.message', { commandId: ID, text: remote }],
    ];
    for (const [type, payload] of cases) {
      const redacted = tokens.redactEventPayload(type, parseEventPayload(type, payload));
      expect(JSON.stringify(redacted)).not.toContain(token);
      expect(JSON.stringify(redacted)).toContain(REDACTED);
      expect(parseEventPayload(type, redacted)).toEqual(redacted);
    }
  });
});

describe('runner commands and capabilities', () => {
  const command = (body: object): unknown => ({ type: 'command', command: body });
  const roundTrip = (body: object): void => {
    expect(parseServerMessage(JSON.stringify(command(body)))).toEqual(command(body));
  };
  const rejected = (body: object): void => {
    expect(() => parseServerMessage(JSON.stringify(command(body)))).toThrow();
  };
  const attach = {
    kind: 'session.attach',
    commandId: ID,
    sessionId: SESSION,
    name: 'elf-run',
    driver: 'fake',
    repoUrl: 'https://github.com/octocat/Hello-World.git',
    nextSeq: 2,
  };
  const prompt = {
    kind: 'session.prompt',
    commandId: ID,
    sessionId: SESSION,
    text: 'Fix the build',
  };
  const link = {
    kind: 'session.link_pull_request',
    commandId: ID,
    sessionId: SESSION,
    requestId: 'pr-1',
    origin: 'agent',
    number: 95,
    title: 'Add a health check',
    draft: false,
    headRef: 'orch/elf-run/root',
    baseRef: 'main',
  };
  const fail = {
    kind: 'session.fail_pull_request',
    commandId: ID,
    sessionId: SESSION,
    requestId: 'pr-1',
    code: 'rate_limited',
    message: 'The git host limits requests; try again later.',
  };

  it('announce the five new capabilities', () => {
    expect(RUNNER_CAPABILITIES).toEqual(
      expect.arrayContaining([
        'git.credentials',
        'git.branches',
        'pull_requests',
        'prompt.source',
        'reviews',
      ]),
    );
    expect(new Set(RUNNER_CAPABILITIES).size).toBe(RUNNER_CAPABILITIES.length);
    const hello = {
      type: 'hello',
      protocolVersion: 1,
      sandboxId: SESSION,
      runnerVersion: '0.0.0',
      sessions: [],
      capabilities: [
        'git.credentials',
        'git.branches',
        'pull_requests',
        'prompt.source',
        'reviews',
      ],
    };
    expect(parseRunnerMessage(JSON.stringify(hello))).toEqual(hello);
  });

  it('attach a session with its branch, or without as before', () => {
    roundTrip(attach);
    roundTrip({ ...attach, branch: 'orch/elf-run/root', baseBranch: 'main' });
    roundTrip({ ...attach, branch: 'orch/elf-run/root' });
    roundTrip({ ...attach, branch: 'orch/elf-run/root', baseBranch: 'release/2026.12' });
  });

  it.each([
    ['a branch that git would read as an option', { branch: '--upload-pack=x' }],
    ['a branch with a space', { branch: 'orch/elf run/root' }],
    ['a branch with ..', { branch: 'orch/../root' }],
    ['an empty branch', { branch: '' }],
    ['a base that git would read as an option', { branch: 'orch/a/root', baseBranch: '-f' }],
    ['a base with a control character', { branch: 'orch/a/root', baseBranch: 'ma\nin' }],
    ['a base with a ref expression', { branch: 'orch/a/root', baseBranch: 'main@{1}' }],
  ])('refuse to attach with %s', (_name, fields) => {
    rejected({ ...attach, ...fields });
  });

  it('send a prompt with a source, or without as before', () => {
    roundTrip(prompt);
    roundTrip({
      ...prompt,
      source: {
        kind: 'ci_failure',
        pullRequestNumber: 90,
        headCommit: SHA,
        attempt: 2,
        checks: [],
      },
    });
    roundTrip({
      ...prompt,
      source: { kind: 'review_request', reviewId: REVIEW, pullRequestNumber: 94, headCommit: SHA },
    });
    rejected({ ...prompt, source: { kind: 'orchestrator' } });
    rejected({ ...prompt, source: null });
  });

  it('tell the runner a pull request is linked, or could not be opened', () => {
    roundTrip(link);
    roundTrip({ ...link, requestId: null, origin: 'detected', draft: true });
    roundTrip({ ...link, requestId: null, origin: 'user' });
    roundTrip(fail);
  });

  it.each([
    ['a link without number', { ...link, number: undefined }],
    ['a link with an unknown origin', { ...link, origin: 'webhook' }],
    ['a link without session', { ...link, sessionId: undefined }],
    ['a link with an empty base', { ...link, baseRef: '' }],
    ['a failure without request', { ...fail, requestId: null }],
    ['a failure with an unknown code', { ...fail, code: 'teapot' }],
    ['a failure without message', { ...fail, message: undefined }],
  ])('refuse %s', (_name, body) => {
    rejected(body);
  });

  it('copy from the link command to its event without loss', () => {
    const { kind: _kind, sessionId: _sessionId, ...rest } = link;
    expect(parseEventPayload('pull_request.linked', rest)).toEqual(rest);
    const { kind: _k, sessionId: _s, ...failure } = fail;
    expect(parseEventPayload('pull_request.failed', failure)).toEqual(failure);
  });

  it('adds the pull request and reviews frames to the session stream', () => {
    expect(SSE_EVENT_NAMES).toEqual({
      sessionEvent: 'session-event',
      status: 'status',
      pullRequest: 'pull-request',
      reviews: 'reviews',
    });
  });
});
