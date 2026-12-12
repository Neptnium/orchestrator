import {
  PullRequestDetailSchema,
  SessionDetailSchema,
  UsageReportSchema,
  parseSessionEvent,
  type AgentDriverId,
  type PullRequestCheck,
  type PullRequestCommit,
  type PullRequestDetail,
  type PullRequestReview,
  type SessionDetail,
  type SessionEvent,
  type UsageMeter,
  type UsageReport,
} from '@app/protocol';
import { FIXTURE_NOW_MINUTES, fixtureId, fixtureTime } from '../../../shared/ids.ts';
import { sessionDetail, sessionEvents, workerBySlug } from '../../../shared/sessions.ts';

/*
 * What the Info panel draws, for SPEC.md's sample sessions: the full pull
 * request of each worker that has one (`GET /api/sessions/:id/pull-request`),
 * the usage reports of the agent accounts (`GET /api/usage`), and the history
 * of speed-trap (V2WorkerInfo.html) with its branch, three pushes and the
 * opening of PR #95, plus the toggles the mockup shows. Every value goes
 * through its protocol schema.
 *
 * Scenarios (`MockApiOptions.infoPullRequest` and `infoUsage`) swap the
 * answer of those routes for one state each: every status combination of a
 * pull request, none, a server without git host, an error, long content;
 * usage under pace, ahead of pace, critical, unknown, expired, unpaced, none.
 */

/** Minutes after the fixture epoch, relative to the samples' "now". */
function ago(minutes: number): string {
  return fixtureTime(FIXTURE_NOW_MINUTES - minutes);
}

/** Minutes after the samples' "now". */
function later(minutes: number): string {
  return fixtureTime(FIXTURE_NOW_MINUTES + minutes);
}

/**
 * A deterministic 40-character commit id.
 *
 * @param prefix - Hex digits it starts with, which tell the fixtures' commits apart.
 * @returns The id.
 */
function sha(prefix: string): string {
  return prefix.padEnd(40, '0');
}

/** Web page of the sample repository on the git host. */
const REPOSITORY_URL = 'https://git.example.com/you/cctf-2';

/** Commit the sample branches start from (`main`). */
const BASE_SHA = sha('7fd1a60b');

/** The speed-trap worker of V2WorkerInfo.html. */
const speedTrap = workerBySlug('speed-trap');

/** speed-trap's three commits, oldest first, with their author dates (minutes before "now"). */
const SPEED_TRAP_COMMITS = [
  {
    sha: sha('3c1b9d2e'),
    subject: 'feat(osint_multi_speed-trap_qr): add Speed Trap motion-blur challenge',
    minutesAgo: 83,
  },
  {
    sha: sha('5be70a44'),
    subject: 'docs(osint_multi_speed-trap_qr): link the background watcher in the write-up',
    minutesAgo: 57,
  },
  {
    sha: sha('065ae1e0'),
    subject: 'fix(osint_multi_speed-trap_qr): limit the speed flag to 3 attempts',
    minutesAgo: 9,
  },
] as const;

/**
 * Id of the Info panel's own copy of speed-trap: the session of
 * V2WorkerInfo.html, with its git history and toggles. Each fixture stream
 * has one owner, so the shared sample stays as it is and this copy (same
 * title, branch and PR #95, not listed in the sidebar) carries what the
 * panel needs.
 */
export const INFO_SESSION_ID = fixtureId(2, 301);

/** Sandbox of {@link INFO_SESSION_ID}. */
const INFO_SANDBOX_ID = fixtureId(3, 301);

/** Driver of {@link INFO_SESSION_ID}: Claude Code, as V2WorkerInfo.html's tab shows. */
const INFO_DRIVER: AgentDriverId = 'claude-code';

/**
 * The history of the Info session: speed-trap's shared events (created,
 * cloned, ready), then its branch, a first push, the pull request the agent
 * opened, and two more pushes.
 *
 * @returns The events, seq continuing the shared ones.
 */
function speedTrapEvents(): SessionEvent[] {
  // Its own sandbox, and Claude Code as in the mockup's tab.
  const base = sessionEvents(speedTrap).map((event) =>
    event.type === 'session.created'
      ? {
          ...event,
          payload: { ...event.payload, sandboxId: INFO_SANDBOX_ID, driver: INFO_DRIVER },
        }
      : event.type === 'session.ready'
        ? { ...event, payload: { ...event.payload, driver: INFO_DRIVER } }
        : event,
  );
  const branch = speedTrap.summary.branch ?? 'ao/speed-trap/root';
  const [feat, docs, fix] = SPEED_TRAP_COMMITS;
  const push = (
    commit: (typeof SPEED_TRAP_COMMITS)[number],
    previous: string | null,
  ): { type: string; at: string; payload: unknown } => ({
    type: 'branch.pushed',
    at: ago(commit.minutesAgo - 1),
    payload: {
      branch,
      headCommit: commit.sha,
      previousCommit: previous,
      forced: false,
      commitCount: 1,
      commits: [
        {
          sha: commit.sha,
          subject: commit.subject,
          authoredAt: ago(commit.minutesAgo),
          replaces: null,
        },
      ],
    },
  });
  const added = [
    {
      type: 'branch.created',
      at: fixtureTime(15, 10),
      payload: { branch, baseBranch: 'main', baseCommit: BASE_SHA },
    },
    push(feat, null),
    {
      type: 'pull_request.linked',
      at: ago(80),
      payload: {
        commandId: fixtureId(4, 501),
        requestId: 'pr-request-1',
        origin: 'agent',
        number: 95,
        title: feat.subject,
        draft: false,
        headRef: branch,
        baseRef: 'main',
      },
    },
    push(docs, feat.sha),
    push(fix, docs.sha),
  ];
  return [
    ...base.map((event) => parseSessionEvent(event)),
    ...added.map((event, index) =>
      parseSessionEvent({
        seq: base.length + index + 1,
        ts: event.at,
        type: event.type,
        payload: event.payload,
      }),
    ),
  ];
}

/** The Info session's events, as its stream replays them. */
export const infoSessionHistory: readonly SessionEvent[] = speedTrapEvents();

/**
 * The Info session as `GET /api/sessions/:id` and its `status` frame return
 * it: speed-trap with its own id and sandbox, Claude Code, its last seq, and the toggles
 * of V2WorkerInfo.html (fix CI failures and review comments on, archive on
 * merge off).
 */
export const infoSession: SessionDetail = (() => {
  const detail = sessionDetail(speedTrap);
  return SessionDetailSchema.parse({
    ...detail,
    id: INFO_SESSION_ID,
    driver: INFO_DRIVER,
    sandboxId: INFO_SANDBOX_ID,
    lastSeq: infoSessionHistory.length,
    automation: {
      fixCiFailures: true,
      fixReviewComments: true,
      archiveOnMerge: false,
      autoReview: false,
    },
    sandbox: detail.sandbox === null ? null : { ...detail.sandbox, id: INFO_SANDBOX_ID },
  });
})();

/** What {@link pullRequest} builds a sample from. */
interface PullRequestInput {
  /** Worker the pull request belongs to. */
  slug: string;
  title: string;
  /** Commits, oldest first: subject and minutes before "now". */
  commits: readonly { sha: string; subject: string; minutesAgo: number }[];
  changedFiles: number | null;
  additions: number | null;
  deletions: number | null;
  checks: PullRequestDetail['checks'];
  reviews: PullRequestDetail['reviews'];
  mergeability: PullRequestDetail['mergeability'];
  autoFixInProgress?: boolean;
  /** Minutes before "now" at which it was opened. */
  openedMinutesAgo: number;
}

/**
 * Builds the pull request of a sample worker, with the number and page of its
 * `SessionSummary.pullRequest` so the card and the sidebar agree.
 *
 * @param input - Its content.
 * @returns The parsed DTO.
 * @throws Error when the worker has no pull request in the shared samples.
 */
function pullRequest(input: PullRequestInput): PullRequestDetail {
  const { summary } = workerBySlug(input.slug);
  if (summary.pullRequest === null) throw new Error(`${input.slug} has no pull request`);
  const head = input.commits.at(-1)?.sha ?? BASE_SHA;
  const commits: PullRequestCommit[] = input.commits.map((commit) => ({
    sha: commit.sha,
    subject: commit.subject,
    authoredAt: ago(commit.minutesAgo),
    authorName: 'cctf-maintainer',
    url: `${REPOSITORY_URL}/commit/${commit.sha}`,
  }));
  return PullRequestDetailSchema.parse({
    host: 'github',
    repository: { owner: 'you', name: 'cctf-2' },
    number: summary.pullRequest.number,
    url: summary.pullRequest.url,
    title: input.title,
    state: 'open',
    draft: false,
    author: 'cctf-maintainer',
    head: { ref: summary.branch ?? `ao/${input.slug}/root`, sha: head },
    base: { ref: 'main', sha: BASE_SHA },
    changedFiles: input.changedFiles,
    additions: input.additions,
    deletions: input.deletions,
    commitCount: commits.length,
    commits,
    checks: input.checks,
    reviews: input.reviews,
    mergeability: input.mergeability,
    autoFixInProgress: input.autoFixInProgress ?? false,
    createdAt: ago(input.openedMinutesAgo),
    updatedAt: ago(Math.min(...input.commits.map((commit) => commit.minutesAgo), 30)),
    closedAt: null,
    mergedAt: null,
    syncedAt: ago(2),
  });
}

/**
 * Checks of a pull request's head commit.
 *
 * @param states - Name and state of each check, in order.
 * @returns The checks, each linking to its run.
 */
function checks(
  states: readonly (readonly [name: string, state: PullRequestCheck['state']])[],
): PullRequestCheck[] {
  return states.map(([name, state], index) => ({
    name,
    state,
    url: `${REPOSITORY_URL}/runs/${String(1000 + index)}`,
  }));
}

/** The nine checks of the sample repository; build, e2e and lint run last. */
const CHECK_NAMES = [
  'typecheck',
  'unit',
  'format',
  'docs',
  'secrets',
  'audit',
  'build',
  'e2e',
  'lint',
] as const;

/**
 * The nine checks, every one in the same state except some.
 *
 * @param state - State of the others.
 * @param overrides - State of some checks, by name.
 * @returns The checks.
 */
function nineChecks(
  state: PullRequestCheck['state'],
  overrides: Partial<Record<(typeof CHECK_NAMES)[number], PullRequestCheck['state']>> = {},
): PullRequestCheck[] {
  return checks(CHECK_NAMES.map((name) => [name, overrides[name] ?? state] as const));
}

/**
 * A review of the git host or of the product's reviewer.
 *
 * @param input - Who, what and when.
 * @returns The review.
 */
function review(input: {
  id: string;
  source: PullRequestReview['source'];
  author: string;
  state: PullRequestReview['state'];
  summary: string;
  commitSha: string;
  minutesAgo: number;
}): PullRequestReview {
  return {
    id: input.id,
    source: input.source,
    author: input.author,
    state: input.state,
    summary: input.summary,
    commitSha: input.commitSha,
    submittedAt: ago(input.minutesAgo),
    url: input.source === 'host' ? `${REPOSITORY_URL}/pull/95#pullrequestreview-${input.id}` : null,
  };
}

/** Head commit of PR #95. */
const SPEED_TRAP_HEAD = SPEED_TRAP_COMMITS[2].sha;

/**
 * PR #95 of V2WorkerInfo.html: checks running (6 of 9 passed), a review
 * required and none submitted, mergeability not computed yet.
 */
export const speedTrapPullRequest: PullRequestDetail = pullRequest({
  slug: 'speed-trap',
  title: SPEED_TRAP_COMMITS[0].subject,
  commits: SPEED_TRAP_COMMITS,
  changedFiles: 50,
  additions: 862,
  deletions: 0,
  checks: {
    state: 'pending',
    items: nineChecks('passing', { build: 'pending', e2e: 'pending', lint: 'pending' }),
  },
  reviews: { state: 'required', items: [] },
  mergeability: { state: 'unknown', hostState: 'unknown' },
  openedMinutesAgo: 80,
});

/** The pull requests of the sample workers that have one (and of the Info session), by session id. */
export const samplePullRequests: Readonly<Record<string, PullRequestDetail>> = {
  [INFO_SESSION_ID]: speedTrapPullRequest,
  [speedTrap.summary.id]: speedTrapPullRequest,
  [workerBySlug('star-trails').summary.id]: pullRequest({
    slug: 'star-trails',
    title: 'feat(osint_multi_star-trails): add Star Trails latitude challenge',
    commits: [
      {
        sha: sha('a17e3b90'),
        subject: 'feat(osint_multi_star-trails): add the trail photo and solver',
        minutesAgo: 70,
      },
      {
        sha: sha('b2c4d6e8'),
        subject: 'test(osint_multi_star-trails): check the latitude tolerance',
        minutesAgo: 14,
      },
    ],
    changedFiles: 31,
    additions: 540,
    deletions: 12,
    checks: { state: 'passing', items: nineChecks('passing', { audit: 'skipped' }) },
    reviews: { state: 'required', items: [] },
    mergeability: { state: 'mergeable', hostState: 'blocked' },
    openedMinutesAgo: 66,
  }),
  [workerBySlug('christmas-bauble').summary.id]: pullRequest({
    slug: 'christmas-bauble',
    title: 'feat(forensics_medium_christmas-bauble_qr): add Bauble Trouble',
    commits: [
      {
        sha: sha('c0ffee12'),
        subject: 'feat(forensics_medium_christmas-bauble_qr): add Bauble Trouble',
        minutesAgo: 95,
      },
    ],
    changedFiles: 48,
    additions: 1476,
    deletions: 0,
    checks: { state: 'passing', items: nineChecks('passing') },
    reviews: {
      state: 'approved',
      items: [
        review({
          id: fixtureId(7, 94),
          source: 'built_in',
          author: 'Opus 5.5 (1M context)',
          state: 'approved',
          summary: 'Le reflet est lisible et le flag tient dans la boule.',
          commitSha: sha('c0ffee12'),
          minutesAgo: 60,
        }),
      ],
    },
    mergeability: { state: 'mergeable', hostState: 'clean' },
    openedMinutesAgo: 92,
  }),
  [workerBySlug('reindeer-tracker').summary.id]: pullRequest({
    slug: 'reindeer-tracker',
    title: 'feat(iot_multi_reindeer-tracker_qr): add the reindeer MQTT broker challenge',
    commits: [
      {
        sha: sha('d00d4e11'),
        subject: 'feat(iot_multi_reindeer-tracker_qr): add the broker and its capture',
        minutesAgo: 50,
      },
    ],
    changedFiles: 22,
    additions: 418,
    deletions: 9,
    checks: {
      state: 'failing',
      items: nineChecks('passing', { e2e: 'failing', lint: 'failing' }),
    },
    reviews: { state: 'none', items: [] },
    mergeability: { state: 'mergeable', hostState: 'unstable' },
    autoFixInProgress: true,
    openedMinutesAgo: 48,
  }),
  [workerBySlug('sleigh-bus').summary.id]: pullRequest({
    slug: 'sleigh-bus',
    title: 'feat(iot_multi_sleigh-bus): add Sleigh Bus CAN challenge',
    commits: [
      {
        sha: sha('e5e5e5e5'),
        subject: 'feat(iot_multi_sleigh-bus): add Sleigh Bus CAN challenge',
        minutesAgo: 110,
      },
    ],
    changedFiles: 17,
    additions: 302,
    deletions: 4,
    checks: { state: 'passing', items: nineChecks('passing') },
    reviews: {
      state: 'required',
      items: [
        review({
          id: '4242',
          source: 'host',
          author: 'octocat',
          state: 'commented',
          summary: 'Looks promising.',
          commitSha: sha('e5e5e5e5'),
          minutesAgo: 40,
        }),
      ],
    },
    mergeability: { state: 'mergeable', hostState: 'blocked' },
    openedMinutesAgo: 105,
  }),
};

/**
 * Pull request scenarios of the Info panel (`MockApiOptions.infoPullRequest`),
 * each answering `GET /api/sessions/:id/pull-request` for any session:
 * PR #95 in one status combination, or a degraded answer.
 */
export const PULL_REQUEST_SCENARIOS = [
  'checks-failing',
  'fixing-ci',
  'conflicts',
  'changes-requested',
  'addressing-review',
  'approved',
  'behind',
  'host-blocked',
  'no-checks',
  'draft',
  'merged',
  'closed',
  'long',
  'none',
  'not-configured',
  'error',
] as const;

/** A pull request scenario, see {@link PULL_REQUEST_SCENARIOS}. */
export type PullRequestScenario = (typeof PULL_REQUEST_SCENARIOS)[number];

/** A review asking for changes on PR #95's head, with two comments. */
const CHANGES_REQUESTED = review({
  id: '5151',
  source: 'host',
  author: 'octocat',
  state: 'changes_requested',
  summary: 'The flag format line still says 5 attempts; the challenge allows 3.',
  commitSha: SPEED_TRAP_HEAD,
  minutesAgo: 12,
});

/** The product's reviewer approving PR #95's head. */
const BUILT_IN_APPROVAL = review({
  id: fixtureId(7, 95),
  source: 'built_in',
  author: 'Opus 5.5 (1M context)',
  state: 'approved',
  summary: 'La limite de 3 essais est bien appliquée au bloc 2.',
  commitSha: SPEED_TRAP_HEAD,
  minutesAgo: 60,
});

/**
 * PR #95 with some fields changed, parsed again.
 *
 * @param changes - Fields to change.
 * @returns The DTO.
 */
function variant(changes: Partial<PullRequestDetail>): PullRequestDetail {
  return PullRequestDetailSchema.parse({ ...speedTrapPullRequest, ...changes });
}

/** PR #95 in each scenario that has one. */
export const pullRequestVariants: Readonly<
  Record<Exclude<PullRequestScenario, 'none' | 'not-configured' | 'error'>, PullRequestDetail>
> = {
  'checks-failing': variant({
    checks: { state: 'failing', items: nineChecks('passing', { e2e: 'failing', lint: 'failing' }) },
    mergeability: { state: 'mergeable', hostState: 'unstable' },
  }),
  'fixing-ci': variant({
    checks: { state: 'failing', items: nineChecks('passing', { e2e: 'failing' }) },
    mergeability: { state: 'mergeable', hostState: 'unstable' },
    autoFixInProgress: true,
  }),
  conflicts: variant({
    checks: { state: 'passing', items: nineChecks('passing') },
    mergeability: { state: 'conflicting', hostState: 'conflicting' },
  }),
  'changes-requested': variant({
    checks: { state: 'passing', items: nineChecks('passing') },
    reviews: { state: 'changes_requested', items: [CHANGES_REQUESTED] },
    mergeability: { state: 'mergeable', hostState: 'blocked' },
  }),
  'addressing-review': variant({
    checks: { state: 'passing', items: nineChecks('passing') },
    reviews: { state: 'changes_requested', items: [CHANGES_REQUESTED] },
    mergeability: { state: 'mergeable', hostState: 'blocked' },
    autoFixInProgress: true,
  }),
  approved: variant({
    checks: { state: 'passing', items: nineChecks('passing') },
    reviews: { state: 'approved', items: [BUILT_IN_APPROVAL] },
    mergeability: { state: 'mergeable', hostState: 'clean' },
  }),
  behind: variant({
    checks: { state: 'passing', items: nineChecks('passing') },
    reviews: { state: 'approved', items: [BUILT_IN_APPROVAL] },
    mergeability: { state: 'mergeable', hostState: 'behind' },
  }),
  'host-blocked': variant({
    checks: { state: 'passing', items: nineChecks('passing') },
    reviews: { state: 'approved', items: [BUILT_IN_APPROVAL] },
    mergeability: { state: 'mergeable', hostState: 'blocked' },
  }),
  'no-checks': variant({
    checks: { state: 'none', items: [] },
    reviews: { state: 'none', items: [] },
    mergeability: { state: 'mergeable', hostState: 'clean' },
  }),
  draft: variant({
    state: 'draft',
    draft: true,
    mergeability: { state: 'unknown', hostState: 'draft' },
  }),
  merged: variant({
    state: 'merged',
    checks: { state: 'passing', items: nineChecks('passing') },
    reviews: { state: 'approved', items: [BUILT_IN_APPROVAL] },
    mergeability: { state: 'mergeable', hostState: 'clean' },
    closedAt: ago(3),
    mergedAt: ago(3),
  }),
  closed: variant({
    state: 'closed',
    closedAt: ago(5),
  }),
  long: variant({
    title:
      'feat(osint_multi_speed-trap_qr): add the Speed Trap motion-blur challenge with its radar capture, the blurred plate, the reference solver, the checker and a write-up that explains the rounding window',
    author: 'cctf-maintainer-with-a-very-long-login-name',
    head: {
      ref: 'ao/speed-trap-motion-blur-radar-capture-and-blurred-plate-follow-up/root',
      sha: SPEED_TRAP_HEAD,
    },
    base: { ref: 'release/2026-winter-ctf-final-round', sha: BASE_SHA },
    changedFiles: 1234,
    additions: 98_765,
    deletions: 43_210,
    checks: {
      state: 'failing',
      items: checks([
        ['typecheck', 'passing'],
        ['integration / postgres-16 / node-24 / shard-1-of-4', 'failing'],
        ['integration / postgres-16 / node-24 / shard-2-of-4', 'failing'],
        ['integration / postgres-16 / node-24 / shard-3-of-4', 'failing'],
        ['e2e / chromium / desktop-1440', 'pending'],
      ]),
    },
    mergeability: { state: 'mergeable', hostState: 'unstable' },
  }),
};

/** A meter of a usage report. */
type MeterInput = Partial<UsageMeter> & Pick<UsageMeter, 'meterId'>;

/** Seconds in a week, the window of the weekly meters. */
const WEEK_SECONDS = 7 * 24 * 3600;

/**
 * A usage meter, every value the driver did not report null.
 *
 * @param input - Its id and what the driver reported.
 * @returns The meter.
 */
function meter(input: MeterInput): UsageMeter {
  return {
    label: null,
    model: null,
    windowSeconds: null,
    usedPercent: null,
    resetsAt: null,
    status: null,
    ...input,
  };
}

/** What one usage scenario reports, for every driver. */
interface UsageInput {
  accountLabel: string | null;
  planLabel: string | null;
  /** Meters, by driver: the model of a per-model meter is the driver's. */
  meters: (driver: AgentDriverId) => UsageMeter[];
}

/** Model a per-model meter of each driver is limited to (SPEC.md's sample names). */
const DRIVER_MODELS: Readonly<Record<AgentDriverId, string>> = {
  'claude-code': 'Fable',
  codex: 'GPT-6.2',
  fake: 'Scripted',
};

/**
 * The usage reports of a scenario: one per driver, reported 3 minutes ago.
 *
 * @param input - Account, plan and meters.
 * @returns The reports, as `GET /api/usage` returns them.
 */
function reports(input: UsageInput): UsageReport[] {
  const drivers: AgentDriverId[] = ['claude-code', 'codex'];
  return drivers.map((driver) =>
    UsageReportSchema.parse({
      driver,
      accountLabel: input.accountLabel,
      planLabel: input.planLabel,
      meters: input.meters(driver),
      sessionId: speedTrap.summary.id,
      reportedAt: ago(3),
    }),
  );
}

/**
 * Usage scenarios of the Info panel (`MockApiOptions.infoUsage`): what
 * `GET /api/usage` answers. `under-pace` is the default (V2WorkerInfo.html).
 */
export const USAGE_SCENARIOS = [
  'under-pace',
  'ahead-of-pace',
  'critical',
  'unknown',
  'expired',
  'unpaced',
  'long',
  'many',
  'none',
  'missing',
  'error',
] as const;

/** A usage scenario, see {@link USAGE_SCENARIOS}. */
export type UsageScenario = (typeof USAGE_SCENARIOS)[number];

/** Sample account of SPEC.md: never a real address. */
const ACCOUNT = 'you@example.com';

/** The reports of each scenario that answers with a list. */
export const usageScenarios: Readonly<
  Record<Exclude<UsageScenario, 'missing' | 'error'>, UsageReport[]>
> = {
  // Day 6 of 7, resets Saturday 19:00 (Paris): both meters well under pace.
  'under-pace': reports({
    accountLabel: ACCOUNT,
    planLabel: 'Max',
    meters: (driver) => [
      meter({
        meterId: 'seven_day',
        label: 'Weekly limit',
        windowSeconds: WEEK_SECONDS,
        usedPercent: 10,
        resetsAt: later(42 * 60),
        status: 'ok',
      }),
      meter({
        meterId: 'seven_day_model',
        label: 'Weekly model limit',
        model: DRIVER_MODELS[driver],
        windowSeconds: WEEK_SECONDS,
        usedPercent: 5,
        resetsAt: later(42 * 60),
        status: 'ok',
      }),
    ],
  }),
  // Day 3 of 7: 64 % used, so the limit comes before the reset.
  'ahead-of-pace': reports({
    accountLabel: ACCOUNT,
    planLabel: 'Max',
    meters: (driver) => [
      meter({
        meterId: 'seven_day',
        label: 'Weekly limit',
        windowSeconds: WEEK_SECONDS,
        usedPercent: 64,
        resetsAt: later(108 * 60),
        status: 'ok',
      }),
      meter({
        meterId: 'seven_day_model',
        label: 'Weekly model limit',
        model: DRIVER_MODELS[driver],
        windowSeconds: WEEK_SECONDS,
        usedPercent: 21,
        resetsAt: later(108 * 60),
        status: 'ok',
      }),
    ],
  }),
  // Day 5 of 7: 93 % used (red) and 88 % on the model (ahead of pace).
  critical: reports({
    accountLabel: ACCOUNT,
    planLabel: 'Max',
    meters: (driver) => [
      meter({
        meterId: 'seven_day',
        label: 'Weekly limit',
        windowSeconds: WEEK_SECONDS,
        usedPercent: 93,
        resetsAt: later(60 * 60),
        status: 'warning',
      }),
      meter({
        meterId: 'seven_day_model',
        label: 'Weekly model limit',
        model: DRIVER_MODELS[driver],
        windowSeconds: WEEK_SECONDS,
        usedPercent: 88,
        resetsAt: later(60 * 60),
        status: 'warning',
      }),
    ],
  }),
  // The driver named its meters but reported no percentage.
  unknown: reports({
    accountLabel: null,
    planLabel: null,
    meters: () => [
      meter({ meterId: 'seven_day', label: 'Weekly limit', windowSeconds: WEEK_SECONDS }),
      meter({ meterId: 'burst', label: 'Burst limit' }),
    ],
  }),
  // The weekly reading is from a window that already reset; the 5-hour one is current.
  expired: reports({
    accountLabel: ACCOUNT,
    planLabel: 'Max',
    meters: () => [
      meter({
        meterId: 'seven_day',
        label: 'Weekly limit',
        windowSeconds: WEEK_SECONDS,
        usedPercent: 71,
        resetsAt: ago(60),
        status: 'ok',
      }),
      meter({
        meterId: 'five_hour',
        label: 'Session limit',
        windowSeconds: 5 * 3600,
        usedPercent: 40,
        resetsAt: later(120),
        status: 'ok',
      }),
    ],
  }),
  // A used percentage without window or reset time: no pace to compare.
  unpaced: reports({
    accountLabel: ACCOUNT,
    planLabel: null,
    meters: () => [
      meter({ meterId: 'weekly', label: 'Weekly limit', usedPercent: 35, status: 'ok' }),
    ],
  }),
  long: reports({
    accountLabel: 'you+cctf-2-winter-final-round-sandbox-account-with-a-long-alias@example.com',
    planLabel: 'Max',
    meters: () => [
      meter({
        meterId: 'seven_day',
        label: 'Weekly limit',
        windowSeconds: WEEK_SECONDS,
        usedPercent: 12,
        resetsAt: later(42 * 60),
        status: 'ok',
      }),
      meter({
        meterId: 'seven_day_model',
        label: 'Weekly model limit',
        model: 'GPT-6.2-Astra (extended context, priority processing tier)',
        windowSeconds: WEEK_SECONDS,
        usedPercent: 3,
        resetsAt: later(42 * 60),
        status: 'ok',
      }),
    ],
  }),
  // Twenty meters (the protocol allows 32): three windows for the account and six models.
  many: reports({
    accountLabel: ACCOUNT,
    planLabel: 'Max',
    meters: () =>
      [null, 'Fable', 'Opus 5.5', 'Sonnet 5.5', 'Haiku 5.5', 'GPT-6.2', 'GPT-6.1']
        .flatMap((model) =>
          (
            [
              ['five_hour', 5 * 3600, 120],
              ['one_day', 24 * 3600, 600],
              ['seven_day', WEEK_SECONDS, 42 * 60],
            ] as const
          ).map(([window, windowSeconds, resetIn], index) =>
            meter({
              meterId: `${window}${model === null ? '' : `_${model.toLowerCase().replace(/[^a-z0-9]+/g, '_')}`}`,
              model,
              windowSeconds,
              usedPercent: (index * 17 + (model?.length ?? 0) * 7) % 95,
              resetsAt: later(resetIn),
              status: 'ok',
            }),
          ),
        )
        .slice(0, 20),
  }),
  none: [],
};
