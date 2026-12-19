import {
  ProjectSchema,
  ProjectSnapshotSchema,
  SessionSummarySchema,
  deriveBoardPlacement,
  sessionSlug,
  workerBranchName,
  type AgentDriverId,
  type BoardState,
  type ChecksState,
  type Mergeability,
  type Project,
  type ProjectSnapshot,
  type PullRequestState,
  type ReviewState,
  type SessionActivity,
  type SessionStatus,
  type SessionSummary,
} from '@app/protocol';
import { FIXTURE_NOW_MINUTES, fixtureId, fixtureTime } from '../shared/ids.ts';

/*
 * Board states the cctf-2 board does not show: a project created a moment
 * ago, with no session yet (the empty board), and a project with one worker
 * per card state of the protocol (BOARD_STATES), one of them with a title
 * and a branch long enough to be cut. Parsed through the protocol schemas;
 * fixtures.test.ts checks each worker lands in its state.
 */

/** A project created a moment ago, without sessions: the empty board. */
export const emptyProject: Project = ProjectSchema.parse({
  id: fixtureId(5, 2),
  name: 'cctf-3',
  repoUrl: 'https://git.example.com/you/cctf-3.git',
  defaultBranch: 'main',
  branchPrefix: 'ao',
  color: '#4f8cff',
  initial: 'c',
  createdAt: fixtureTime(110),
  updatedAt: fixtureTime(110),
});

/** A project whose workers show every card state, for the card state screenshots and tests. */
export const statesProject: Project = ProjectSchema.parse({
  id: fixtureId(5, 3),
  name: 'board-states',
  repoUrl: 'https://git.example.com/you/cctf-2.git',
  defaultBranch: 'main',
  branchPrefix: 'ao',
  color: '#22a6a1',
  initial: 'b',
  createdAt: fixtureTime(0),
  updatedAt: fixtureTime(0),
});

/** Pull request of a states worker. */
interface StatePullRequest {
  number: number;
  state?: PullRequestState;
  checks: ChecksState;
  review: ReviewState;
  mergeable?: Mergeability;
  autoFixInProgress?: boolean;
}

/** A worker of the states project: the card state it must show, and what gives it. */
interface StateWorkerInput {
  /** The card state `deriveBoardPlacement` must give. */
  expected: BoardState;
  title: string;
  /** Session name, which gives the branch slug. */
  name: string;
  driver: AgentDriverId;
  status: SessionStatus;
  activity: SessionActivity;
  pr: StatePullRequest | null;
  idleMinutes: number;
}

/** A worker of the states project, with the card state it shows. */
export interface StateWorkerFixture {
  /** Card state it shows. */
  expected: BoardState;
  /** What the API returns for it. */
  summary: SessionSummary;
}

/** Title of the long-content worker: wraps past two lines on a card. */
export const LONG_TITLE =
  'Reverse hard : déchiffrement du firmware du traîneau, extraction de la clé AES depuis la mémoire flash et reconstruction complète du protocole radio (sleigh-firmware)';

/** One worker per card state, in BOARD_STATES order. */
const STATE_WORKERS: readonly StateWorkerInput[] = [
  {
    expected: 'starting',
    title: 'Web easy : cookie de session du lutin (elf-cookie)',
    name: 'elf-cookie',
    driver: 'claude-code',
    status: 'provisioning',
    activity: 'starting',
    pr: null,
    idleMinutes: 0,
  },
  {
    expected: 'working',
    title: 'Crypto medium : chiffre de Vigenère du Père Noël (santa-vigenere)',
    name: 'santa-vigenere',
    driver: 'codex',
    status: 'running',
    activity: 'working',
    pr: null,
    idleMinutes: 3,
  },
  {
    expected: 'needs_input',
    title: 'Pwn easy : débordement dans la hotte (sack-overflow)',
    name: 'sack-overflow',
    driver: 'claude-code',
    status: 'waiting_permission',
    activity: 'needs_input',
    pr: null,
    idleMinutes: 1,
  },
  {
    expected: 'blocked',
    title: 'Needs permission to fetch fixtures',
    name: 'fixture-permission',
    driver: 'codex',
    status: 'waiting_permission',
    activity: 'blocked',
    pr: null,
    idleMinutes: 2,
  },
  {
    expected: 'disconnected',
    title: 'Sandbox connection expired',
    name: 'offline-worker',
    driver: 'codex',
    status: 'running',
    activity: 'disconnected',
    pr: null,
    idleMinutes: 4,
  },
  {
    expected: 'idle',
    title: LONG_TITLE,
    name: 'reverse-hard-dechiffrement-du-firmware-du-traineau',
    driver: 'codex',
    status: 'ready',
    activity: 'idle',
    pr: null,
    idleMinutes: 35,
  },
  {
    expected: 'stopped',
    title: 'Misc easy : quiz des rennes (reindeer-quiz)',
    name: 'reindeer-quiz',
    driver: 'claude-code',
    status: 'stopped',
    activity: 'stopped',
    pr: null,
    idleMinutes: 50,
  },
  {
    expected: 'failed',
    title: 'Web medium : injection dans la liste de souhaits (wishlist-sqli)',
    name: 'wishlist-sqli',
    driver: 'claude-code',
    status: 'ready',
    activity: 'failed',
    pr: null,
    idleMinutes: 6,
  },
  {
    expected: 'fixing_ci',
    title: 'Forensics easy : journal du traîneau (sleigh-log)',
    name: 'sleigh-log',
    driver: 'claude-code',
    status: 'running',
    activity: 'working',
    pr: { number: 101, checks: 'failing', review: 'required', autoFixInProgress: true },
    idleMinutes: 0,
  },
  {
    expected: 'fixing_conflicts',
    title: 'Crypto easy : XOR du papier cadeau (gift-xor)',
    name: 'gift-xor',
    driver: 'codex',
    status: 'running',
    activity: 'working',
    pr: {
      number: 102,
      checks: 'passing',
      review: 'required',
      mergeable: 'conflicting',
      autoFixInProgress: true,
    },
    idleMinutes: 2,
  },
  {
    expected: 'fixing_review',
    title: 'OSINT easy : carte postale de Laponie (lapland-postcard)',
    name: 'lapland-postcard',
    driver: 'claude-code',
    status: 'running',
    activity: 'working',
    pr: { number: 103, checks: 'passing', review: 'changes_requested', autoFixInProgress: true },
    idleMinutes: 4,
  },
  {
    expected: 'checks_failed',
    title: 'Reverse medium : générateur de clés du jouet (toy-keygen)',
    name: 'toy-keygen',
    driver: 'codex',
    status: 'ready',
    activity: 'idle',
    pr: { number: 104, checks: 'failing', review: 'required' },
    idleMinutes: 8,
  },
  {
    expected: 'not_mergeable',
    title: "Web hard : désérialisation dans l'atelier (workshop-deser)",
    name: 'workshop-deser',
    driver: 'claude-code',
    status: 'ready',
    activity: 'idle',
    pr: { number: 105, checks: 'passing', review: 'required', mergeable: 'conflicting' },
    idleMinutes: 15,
  },
  {
    expected: 'checks_running',
    title: 'Hardware medium : guirlande sur bus SPI (spi-garland)',
    name: 'spi-garland',
    driver: 'codex',
    status: 'ready',
    activity: 'idle',
    pr: { number: 106, checks: 'pending', review: 'required' },
    idleMinutes: 2,
  },
  {
    expected: 'changes_requested',
    title: 'Pwn medium : format string du lutin (elf-printf)',
    name: 'elf-printf',
    driver: 'claude-code',
    status: 'ready',
    activity: 'idle',
    pr: { number: 107, checks: 'passing', review: 'changes_requested' },
    idleMinutes: 25,
  },
  {
    expected: 'awaiting_review',
    title: 'Misc medium : sudoku des étoiles (star-sudoku)',
    name: 'star-sudoku',
    driver: 'codex',
    status: 'ready',
    activity: 'idle',
    pr: { number: 108, checks: 'passing', review: 'required' },
    idleMinutes: 13,
  },
  {
    expected: 'approved',
    title: 'Crypto hard : courbe elliptique du sapin (fir-ecc)',
    name: 'fir-ecc',
    driver: 'claude-code',
    status: 'ready',
    activity: 'idle',
    pr: { number: 109, checks: 'passing', review: 'approved' },
    idleMinutes: 60,
  },
  {
    expected: 'checks_passing',
    title: 'Forensics medium : mémoire de la boule à neige (snowglobe-mem)',
    name: 'snowglobe-mem',
    driver: 'codex',
    status: 'ready',
    activity: 'idle',
    pr: { number: 110, checks: 'passing', review: 'none' },
    idleMinutes: 45,
  },
  {
    expected: 'ready_to_merge',
    title: 'Web easy : robots.txt du pôle Nord (northpole-robots)',
    name: 'northpole-robots',
    driver: 'claude-code',
    status: 'ready',
    activity: 'idle',
    pr: { number: 111, checks: 'none', review: 'none' },
    idleMinutes: 90,
  },
  {
    expected: 'merged',
    title: 'OSINT medium : trajet du traîneau (sleigh-flight)',
    name: 'sleigh-flight',
    driver: 'codex',
    status: 'stopped',
    activity: 'stopped',
    pr: { number: 112, state: 'merged', checks: 'passing', review: 'approved' },
    idleMinutes: 110,
  },
  {
    expected: 'closed',
    title: 'Stego easy : message dans la neige (snow-message)',
    name: 'snow-message',
    driver: 'claude-code',
    status: 'stopped',
    activity: 'stopped',
    pr: { number: 113, state: 'closed', checks: 'none', review: 'required' },
    idleMinutes: 100,
  },
];

/**
 * Builds a states worker.
 *
 * @param index - Position in {@link STATE_WORKERS}, from 0.
 * @param input - The worker.
 * @returns The fixture (summary parsed).
 */
function stateWorker(index: number, input: StateWorkerInput): StateWorkerFixture {
  const updatedAt = fixtureTime(FIXTURE_NOW_MINUTES - input.idleMinutes);
  const summary = SessionSummarySchema.parse({
    id: fixtureId(2, 200 + index),
    name: input.name,
    status: input.status,
    driver: input.driver,
    repoUrl: statesProject.repoUrl,
    sandboxId: fixtureId(3, 200 + index),
    lastSeq: 4,
    createdAt: fixtureTime(index * 2),
    updatedAt,
    projectId: statesProject.id,
    title: input.title,
    branch: workerBranchName(statesProject.branchPrefix, sessionSlug(input.name)),
    activity: input.activity,
    lastActivityAt: updatedAt,
    pullRequest:
      input.pr === null
        ? null
        : {
            number: input.pr.number,
            url: `https://git.example.com/you/cctf-2/pull/${input.pr.number}`,
            state: input.pr.state ?? 'open',
            checks: input.pr.checks,
            review: input.pr.review,
            mergeable: input.pr.mergeable ?? 'mergeable',
            autoFixInProgress: input.pr.autoFixInProgress,
          },
  });
  return { expected: input.expected, summary };
}

/** One worker per card state of the protocol, in BOARD_STATES order. */
export const stateWorkers: readonly StateWorkerFixture[] = STATE_WORKERS.map((input, index) =>
  stateWorker(index, input),
);

/**
 * The card state a states worker shows, as the protocol derives it.
 *
 * @param fixture - The worker.
 * @returns Its board state, or null when it is off the board.
 */
export function derivedState(fixture: StateWorkerFixture): BoardState | null {
  const { summary } = fixture;
  return (
    deriveBoardPlacement({
      role: summary.role,
      archived: summary.archivedAt !== null,
      activity: summary.activity,
      pullRequest: summary.pullRequest,
    })?.state ?? null
  );
}

/**
 * The `snapshot` frames of the board-only projects (the empty one and the
 * states one), by project id.
 *
 * @returns The snapshots, parsed.
 */
export function boardProjectStreams(): Record<string, ProjectSnapshot> {
  const newestFirst = [...stateWorkers]
    .map((fixture) => fixture.summary)
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  return {
    [emptyProject.id]: ProjectSnapshotSchema.parse({
      project: emptyProject,
      sessions: [],
      archivedSessionCount: 0,
    }),
    [statesProject.id]: ProjectSnapshotSchema.parse({
      project: statesProject,
      sessions: newestFirst,
      archivedSessionCount: 0,
    }),
  };
}
