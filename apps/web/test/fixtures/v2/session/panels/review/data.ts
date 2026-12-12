import {
  PullRequestDetailSchema,
  ReviewRunSchema,
  SessionDetailSchema,
  SessionReviewsSchema,
  parseSessionEvent,
  type PullRequestDetail,
  type PullRequestState,
  type ReviewComment,
  type ReviewRun,
  type ReviewTrigger,
  type ReviewerAgent,
  type SessionDetail,
  type SessionEvent,
  type SessionReviews,
} from '@app/protocol';
import { FIXTURE_NOW, FIXTURE_NOW_MINUTES, fixtureId, fixtureTime } from '../../../shared/ids.ts';
import { project } from '../../../shared/project.ts';
import { archivedWorkers, workers, type V2WorkerFixture } from '../../../shared/sessions.ts';

/*
 * Review panel samples (docs/protocol.md, "Review"): the runs of the sample
 * workers' pull requests in every state the panel draws, the pull requests'
 * details (head commit), and a reviewer session. Every value goes through
 * its protocol schema. Run ids use scope 7 of `fixtureId`; the reviewer
 * session is session 60.
 */

/** Every scenario the Review panel is drawn in. */
export const REVIEW_SCENARIOS = [
  'no-pull-request',
  'ready',
  'draft',
  'queued',
  'reviewing',
  'approved',
  'approved-comments',
  'changes-delivered',
  'changes-undelivered',
  'cancelled',
  'failed',
  'closed',
  'history',
  'unavailable',
  'error',
] as const;

/** A scenario of the Review panel, see {@link REVIEW_SCENARIOS}. */
export type ReviewScenarioName = (typeof REVIEW_SCENARIOS)[number];

/** What the review routes answer for a session in one scenario. */
export interface ReviewScenario {
  /** `GET .../reviews`: the reviews, or the HTTP status of a failure. */
  reviews: SessionReviews | { status: number };
  /** `GET .../pull-request`: the detail, or null for a 404. */
  pullRequest: PullRequestDetail | null;
}

/** The scenario of each sample worker when a test or shot names none. */
export const DEFAULT_REVIEW_SCENARIOS: Readonly<Record<string, ReviewScenarioName>> = {
  'christmas-bauble': 'approved',
  'speed-trap': 'changes-delivered',
  'sleigh-bus': 'reviewing',
  'star-trails': 'ready',
  'reindeer-tracker': 'changes-undelivered',
};

/** Pull request titles of the sample workers (the mockups' where they show one). */
const PULL_REQUEST_TITLES: Readonly<Record<string, string>> = {
  'christmas-bauble': 'feat(forensics_medium_christmas-bauble_qr): add Bauble Trouble',
  'speed-trap': 'feat(osint_multi_speed-trap_qr): add Speed Trap motion-blur challenge',
  'sleigh-bus': 'feat(iot_multi_sleigh-bus): add Sleigh Bus CAN challenge',
  'star-trails': 'feat(osint_multi_star-trails): add Star Trails latitude challenge',
  'reindeer-tracker': 'feat(iot_multi_reindeer-tracker_qr): add the reindeer MQTT broker',
};

/** End of every sample commit id; each starts with its own 7 characters. */
const COMMIT_TAIL = '0b01f91b314f59955a4e4d4e80d8edf22';

/**
 * A sample commit id.
 *
 * @param prefix - Its first 7 hex characters (what the panel shows).
 * @returns A 40-character id.
 */
function commit(prefix: string): string {
  return `${prefix}${COMMIT_TAIL}`;
}

/** Head commit of the sample pull requests. */
export const HEAD_COMMIT = commit('065ae1e');

/** Earlier head commits, newest first. */
const OLDER_COMMITS = [
  '9c41d7a',
  '3f0e2b8',
  'b7d2c40',
  '58e1f03',
  'd02a9c6',
  '7e6b5a1',
  'a4c3f92',
  '1d8e7b5',
  'c9f0a2e',
  '62b4d18',
  'e5a7c03',
  '4b9d6f7',
  '8f3c1e0',
  '2a6e9d4',
].map(commit);

/** The mockup's reviewer: Claude Code with Opus 5.5 (1M context). */
export const OPUS_1M: ReviewerAgent = { driver: 'claude-code', model: 'opus-5.5-1m', effort: null };

/** A Codex reviewer with a chosen effort. */
const CODEX_SOL: ReviewerAgent = { driver: 'codex', model: 'gpt-6.2-sol', effort: 'high' };

/** The reviewer session (role `reviewer`) of the speed-trap review. */
export const REVIEWER_SESSION_ID = fixtureId(2, 60);

/** The run of a `POST .../reviews` the mock accepts. */
export const CREATED_REVIEW_ID = fixtureId(7, 900);

/** The prompt of a `POST /api/reviews/:id/deliver` the mock accepts. */
export const DELIVERY_COMMAND_ID = fixtureId(4, 900);

/** The speed-trap review's comments, as V2Panels.html shows them. */
export const SPEED_TRAP_COMMENTS: ReviewComment[] = [
  {
    path: 'osint_multi_speed-trap_qr/README.2.md',
    line: 14,
    body: 'The flag format line still says 5 attempts; the challenge allows 3.',
    severity: 'blocking',
  },
  {
    path: 'osint_multi_speed-trap_qr/challenge.toml',
    line: 41,
    body: 'Say in the comment why only block 2 gets a limit.',
    severity: 'suggestion',
  },
];

/** A path long enough to be cut with an ellipsis in the panel's file chip. */
export const LONG_PATH =
  'osint_multi_speed-trap_qr/files/radar_capture_2026-12-08T07-42-13Z_plate-blurred_highres_final_v3.meta.json';

/** A comment body long enough to start folded ("Show more"). */
export const LONG_COMMENT = [
  'The checker accepts any plate that matches the regular expression, so a player can brute-force the flag without reading the photo at all. Three things would close it:',
  '',
  '1. Compare against the exact plate (`GE-1224-NOEL`), case-insensitive, after stripping spaces and dashes.',
  '2. Count the attempts per team in `checker.py`, not per session: a new session resets the counter today.',
  '3. Log the rejected guesses with their timestamp, so the organisers can tell a brute force from a typo.',
  '',
  '```python',
  'def check(guess: str, team: str) -> bool:',
  '    attempts[team] += 1',
  '    if attempts[team] > MAX_ATTEMPTS:',
  '        return False',
  '    return normalise(guess) == normalise(FLAG_PLATE)',
  '```',
  '',
  'The write-up already says the flag is case-insensitive, so nothing changes for honest players. The motion blur in `radar_capture.jpg` still makes the plate readable only after the deconvolution step, which is the point of the challenge; keep that part as it is.',
].join('\n');

/** The undelivered review's comments: several files, a whole-file comment, lines out of order, a long body. */
export const UNDELIVERED_COMMENTS: ReviewComment[] = [
  {
    path: 'osint_multi_speed-trap_qr/checker.py',
    line: 58,
    body: LONG_COMMENT,
    severity: 'blocking',
  },
  {
    path: 'osint_multi_speed-trap_qr/README.2.md',
    line: null,
    body: 'The write-up never says which tool recovers the plate; name `deconvolve.py`.',
    severity: 'suggestion',
  },
  {
    path: 'osint_multi_speed-trap_qr/checker.py',
    line: 12,
    body: '`MAX_ATTEMPTS` belongs in `challenge.toml` with the other limits.',
    severity: 'suggestion',
  },
  {
    path: LONG_PATH,
    line: 3,
    body: 'Typo: "blured" → "blurred".',
    severity: 'nit',
  },
];

/** What a sample run is built from. */
interface RunInput {
  /** Run number within its scenario's block of ids. */
  id: number;
  /** The worker it reviews. */
  worker: V2WorkerFixture;
  status: ReviewRun['status'];
  trigger: ReviewTrigger;
  head: string;
  agent?: ReviewerAgent;
  verdict?: ReviewRun['verdict'];
  summary?: string;
  comments?: ReviewComment[];
  /** Minutes after the epoch the comments were sent, or null. */
  delivered?: number | null;
  reason?: string | null;
  /** Minutes after the epoch: request, start (null: not started), end (null: not final). */
  requested: number;
  started?: number | null;
  ended?: number | null;
  archived?: number | null;
  reviewerSessionId?: string | null;
}

/**
 * A sample time, to the second.
 *
 * @param minutes - Minutes after the epoch, possibly fractional (119.8 is 12 s before "now").
 * @returns The timestamp.
 */
function at(minutes: number): string {
  return fixtureTime(0, Math.round(minutes * 60));
}

/**
 * The pull request number of a sample worker (99 for one without).
 *
 * @param worker - The worker.
 * @returns Its number.
 */
function pullRequestNumberOf(worker: V2WorkerFixture): number {
  return worker.pr ?? 99;
}

/**
 * Builds and parses a review run.
 *
 * @param input - See {@link RunInput}.
 * @returns The run.
 */
function run(input: RunInput): ReviewRun {
  const completed = input.status === 'completed';
  return ReviewRunSchema.parse({
    id: fixtureId(7, input.id),
    sessionId: input.worker.summary.id,
    reviewerSessionId: input.reviewerSessionId ?? fixtureId(2, 200 + input.id),
    pullRequestNumber: pullRequestNumberOf(input.worker),
    pullRequestTitle: PULL_REQUEST_TITLES[input.worker.slug] ?? input.worker.title,
    headCommit: input.head,
    agent: input.agent ?? reviewerOf(input.worker),
    trigger: input.trigger,
    status: input.status,
    verdict: completed ? (input.verdict ?? 'approved') : null,
    summary: completed ? (input.summary ?? '') : null,
    comments: completed ? (input.comments ?? []) : [],
    delivery:
      input.delivered === undefined || input.delivered === null
        ? null
        : { commandId: fixtureId(4, 300 + input.id), deliveredAt: at(input.delivered) },
    reason: input.reason ?? null,
    requestedAt: at(input.requested),
    startedAt: input.started === undefined || input.started === null ? null : at(input.started),
    endedAt: input.ended === undefined || input.ended === null ? null : at(input.ended),
    archivedAt: input.archived === undefined || input.archived === null ? null : at(input.archived),
  });
}

/**
 * The detail of a sample worker's pull request.
 *
 * @param worker - The worker.
 * @param state - Its state.
 * @returns The detail, parsed.
 */
function pullRequestOf(
  worker: V2WorkerFixture,
  state: PullRequestState = 'open',
): PullRequestDetail {
  const number = pullRequestNumberOf(worker);
  const closed = state === 'closed' || state === 'merged';
  return PullRequestDetailSchema.parse({
    host: 'github',
    repository: { owner: 'you', name: project.name },
    number,
    url: `https://git.example.com/you/cctf-2/pull/${String(number)}`,
    title: PULL_REQUEST_TITLES[worker.slug] ?? worker.title,
    state,
    draft: state === 'draft',
    author: 'you',
    head: { ref: worker.summary.branch ?? `ao/${worker.slug}/root`, sha: HEAD_COMMIT },
    base: { ref: 'main', sha: commit('f1e2d3c') },
    changedFiles: 50,
    additions: 862,
    deletions: 0,
    commitCount: 3,
    commits: [],
    checks: { state: 'passing', items: [] },
    reviews: { state: 'none', items: [] },
    mergeability: { state: 'mergeable', hostState: closed ? 'unknown' : 'clean' },
    autoFixInProgress: false,
    createdAt: fixtureTime(10),
    updatedAt: fixtureTime(FIXTURE_NOW_MINUTES - 5),
    closedAt: closed ? fixtureTime(FIXTURE_NOW_MINUTES - 3) : null,
    mergedAt: state === 'merged' ? fixtureTime(FIXTURE_NOW_MINUTES - 3) : null,
    syncedAt: FIXTURE_NOW,
  });
}

/**
 * The reviewer agent a worker's runs use by default: the mockup's for the
 * Claude Code workers, the worker's own driver with its defaults otherwise
 * (what the server answers until projects define a reviewer).
 *
 * @param worker - The worker.
 * @returns The agent.
 */
function reviewerOf(worker: V2WorkerFixture): ReviewerAgent {
  return worker.summary.driver === 'claude-code'
    ? OPUS_1M
    : { driver: worker.summary.driver, model: null, effort: null };
}

/**
 * Twelve earlier runs of a pull request, newest first, in every final state
 * and trigger, the last two archived.
 *
 * @param worker - The worker.
 * @param base - First id of the block.
 * @returns The runs.
 */
function earlierRuns(worker: V2WorkerFixture, base: number): ReviewRun[] {
  const shapes: Pick<RunInput, 'status' | 'trigger' | 'verdict' | 'comments' | 'reason'>[] = [
    {
      status: 'completed',
      trigger: 'auto',
      verdict: 'changes_requested',
      comments: SPEED_TRAP_COMMENTS,
    },
    {
      status: 'cancelled',
      trigger: 'auto',
      reason: 'Replaced: the pull request got a new head commit.',
    },
    { status: 'completed', trigger: 'rerun', verdict: 'approved' },
    { status: 'failed', trigger: 'manual', reason: "The reviewer's turn ended without a result." },
    {
      status: 'completed',
      trigger: 'manual',
      verdict: 'approved',
      comments: [SPEED_TRAP_COMMENTS[1]!],
    },
  ];
  return Array.from({ length: 14 }, (_, index) => {
    const shape = shapes[index % shapes.length]!;
    const requested = FIXTURE_NOW_MINUTES - 12 - index * 7;
    const delivered =
      shape.status === 'completed' && (shape.comments?.length ?? 0) > 0 ? requested + 6 : null;
    return run({
      id: base + index,
      worker,
      ...shape,
      head: OLDER_COMMITS[index]!,
      agent: index % 3 === 2 ? CODEX_SOL : reviewerOf(worker),
      summary: shape.status === 'completed' ? 'Earlier pass on this pull request.' : undefined,
      delivered,
      requested,
      started: requested + 1,
      ended: requested + 5,
      archived: index >= 12 ? FIXTURE_NOW_MINUTES - 2 : null,
    });
  });
}

/**
 * The reviews and pull request of a worker in one scenario.
 *
 * @param name - The scenario.
 * @param worker - The worker whose page shows the panel.
 * @returns What the routes answer.
 */
export function reviewScenario(name: ReviewScenarioName, worker: V2WorkerFixture): ReviewScenario {
  const index = REVIEW_SCENARIOS.indexOf(name);
  const base = (index + 1) * 50;
  const reviewer = reviewerOf(worker);
  const reviews = (runs: ReviewRun[]): SessionReviews =>
    SessionReviewsSchema.parse({ reviewer, runs });
  const open = pullRequestOf(worker);
  const now = FIXTURE_NOW_MINUTES;
  switch (name) {
    case 'no-pull-request':
      return { reviews: reviews([]), pullRequest: null };
    case 'ready':
      return { reviews: reviews([]), pullRequest: open };
    case 'draft':
      return { reviews: reviews([]), pullRequest: pullRequestOf(worker, 'draft') };
    case 'queued':
      return {
        reviews: reviews([
          run({
            id: base,
            worker,
            status: 'requested',
            trigger: 'manual',
            head: HEAD_COMMIT,
            requested: now - 0.2,
          }),
        ]),
        pullRequest: open,
      };
    case 'reviewing':
      return {
        reviews: reviews([
          run({
            id: base,
            worker,
            status: 'running',
            trigger: 'auto',
            head: HEAD_COMMIT,
            requested: now - 3,
            started: now - 2,
          }),
          run({
            id: base + 1,
            worker,
            status: 'completed',
            trigger: 'auto',
            head: OLDER_COMMITS[0]!,
            verdict: 'changes_requested',
            summary: 'Two things to fix before merging.',
            comments: SPEED_TRAP_COMMENTS,
            delivered: now - 40,
            requested: now - 70,
            started: now - 69,
            ended: now - 41,
          }),
        ]),
        pullRequest: open,
      };
    case 'approved':
      return {
        reviews: reviews([
          run({
            id: base,
            worker,
            status: 'completed',
            trigger: 'manual',
            head: HEAD_COMMIT,
            verdict: 'approved',
            summary:
              'Clean challenge: the reflection in the bauble is recoverable with the documented steps, and `solve.py` finds the flag.',
            requested: now - 75,
            started: now - 74,
            ended: now - 60,
          }),
        ]),
        pullRequest: open,
      };
    case 'approved-comments':
      return {
        reviews: reviews([
          run({
            id: base,
            worker,
            status: 'completed',
            trigger: 'auto',
            head: HEAD_COMMIT,
            verdict: 'approved',
            summary: 'Ready to merge. Two small things the author may take or leave.',
            comments: [UNDELIVERED_COMMENTS[2]!, UNDELIVERED_COMMENTS[3]!],
            requested: now - 30,
            started: now - 29,
            ended: now - 18,
          }),
        ]),
        pullRequest: open,
      };
    case 'changes-delivered':
      return {
        reviews: reviews([
          run({
            id: base,
            worker,
            status: 'completed',
            trigger: 'auto',
            head: HEAD_COMMIT,
            verdict: 'changes_requested',
            agent: OPUS_1M,
            summary: 'The challenge works; two things to fix before merging.',
            comments: SPEED_TRAP_COMMENTS,
            delivered: now - 11,
            requested: now - 40,
            started: now - 39,
            ended: now - 12,
            reviewerSessionId: REVIEWER_SESSION_ID,
          }),
        ]),
        pullRequest: open,
      };
    case 'changes-undelivered':
      return {
        reviews: reviews([
          run({
            id: base,
            worker,
            status: 'completed',
            trigger: 'manual',
            head: HEAD_COMMIT,
            agent: CODEX_SOL,
            verdict: 'changes_requested',
            summary:
              'The motion-blur part is solid, but the checker can be brute-forced. Fix the blocking comment before merging; the rest are suggestions.',
            comments: UNDELIVERED_COMMENTS,
            requested: now - 20,
            started: now - 19,
            ended: now - 6,
          }),
        ]),
        pullRequest: open,
      };
    case 'cancelled':
      return {
        reviews: reviews([
          run({
            id: base,
            worker,
            status: 'cancelled',
            trigger: 'manual',
            head: HEAD_COMMIT,
            reason: 'Cancelled from the Review panel.',
            requested: now - 9,
            started: now - 8,
            ended: now - 7,
          }),
        ]),
        pullRequest: open,
      };
    case 'failed':
      return {
        reviews: reviews([
          run({
            id: base,
            worker,
            status: 'failed',
            trigger: 'auto',
            head: HEAD_COMMIT,
            reason:
              'The reviewer session could not start: its runner did not connect within 2 minutes.',
            requested: now - 15,
            ended: now - 13,
          }),
        ]),
        pullRequest: open,
      };
    case 'closed':
      return {
        reviews: reviews([
          run({
            id: base,
            worker,
            status: 'completed',
            trigger: 'auto',
            head: HEAD_COMMIT,
            verdict: 'approved',
            summary: 'Approved.',
            requested: now - 50,
            started: now - 49,
            ended: now - 35,
          }),
        ]),
        pullRequest: pullRequestOf(worker, 'merged'),
      };
    case 'history':
      return {
        reviews: reviews([
          run({
            id: base,
            worker,
            status: 'completed',
            trigger: 'rerun',
            head: HEAD_COMMIT,
            verdict: 'changes_requested',
            summary: 'Still one blocking comment from the last pass.',
            comments: [SPEED_TRAP_COMMENTS[0]!],
            delivered: now - 2,
            requested: now - 9,
            started: now - 8,
            ended: now - 3,
          }),
          ...earlierRuns(worker, base + 1),
        ]),
        pullRequest: open,
      };
    case 'unavailable':
      return { reviews: { status: 404 }, pullRequest: null };
    case 'error':
      return { reviews: { status: 500 }, pullRequest: null };
  }
}

/** Every sample worker, archived ones included. */
const sampleWorkers = [...workers, ...archivedWorkers];

/**
 * The sample worker with a session id.
 *
 * @param sessionId - Session id.
 * @returns The worker, or undefined (another session).
 */
export function workerById(sessionId: string): V2WorkerFixture | undefined {
  return sampleWorkers.find((worker) => worker.summary.id === sessionId);
}

/** The worker the reviewer session reviews for. */
const speedTrap = sampleWorkers.find((worker) => worker.slug === 'speed-trap')!;

/** The reviewer session's runs: the speed-trap review it performed. */
export const reviewerSessionReviews: SessionReviews = SessionReviewsSchema.parse({
  reviewer: OPUS_1M,
  runs: (reviewScenario('changes-delivered', speedTrap).reviews as SessionReviews).runs,
});

/** The reviewer session's snapshot: role `reviewer`, idle after its review. */
export const reviewerSession: SessionDetail = SessionDetailSchema.parse({
  id: REVIEWER_SESSION_ID,
  name: 'review-pr-95',
  status: 'ready',
  driver: 'claude-code',
  repoUrl: project.repoUrl,
  sandboxId: fixtureId(3, 60),
  lastSeq: 3,
  createdAt: fixtureTime(FIXTURE_NOW_MINUTES - 41),
  updatedAt: fixtureTime(FIXTURE_NOW_MINUTES - 12),
  projectId: project.id,
  role: 'reviewer',
  title: 'Review of PR #95 (speed-trap)',
  model: 'opus-5.5-1m',
  activity: 'idle',
  lastActivityAt: fixtureTime(FIXTURE_NOW_MINUTES - 12),
  sandbox: {
    id: fixtureId(3, 60),
    status: 'running',
    provider: 'docker',
    providerRef: 'orch-sbx-review-pr-95',
    runnerConnected: true,
    statusReason: null,
    createdAt: fixtureTime(FIXTURE_NOW_MINUTES - 41),
    updatedAt: fixtureTime(FIXTURE_NOW_MINUTES - 12),
  },
});

/** The reviewer session's history: created, workspace ready, agent ready. */
export const reviewerSessionEvents: SessionEvent[] = [
  {
    type: 'session.created',
    payload: {
      name: reviewerSession.name,
      repoUrl: project.repoUrl,
      driver: 'claude-code',
      sandboxId: fixtureId(3, 60),
    },
  },
  {
    type: 'workspace.ready',
    payload: { path: project.path, repoUrl: project.repoUrl, commit: HEAD_COMMIT.slice(0, 7) },
  },
  {
    type: 'session.ready',
    payload: { workdir: project.path, driver: 'claude-code', runnerVersion: '0.1.0' },
  },
].map((body, index) =>
  parseSessionEvent({
    seq: index + 1,
    ts: fixtureTime(FIXTURE_NOW_MINUTES - 41, index * 5),
    ...body,
  }),
);

/** Every run of every scenario, for the routes addressed by run id. */
export function allScenarioRuns(): ReviewRun[] {
  const byId = new Map<string, ReviewRun>();
  for (const worker of sampleWorkers) {
    for (const name of REVIEW_SCENARIOS) {
      const { reviews } = reviewScenario(name, worker);
      if (!('runs' in reviews)) continue;
      for (const review of reviews.runs) if (!byId.has(review.id)) byId.set(review.id, review);
    }
  }
  return [...byId.values()];
}
