import {
  BoardSchema,
  SessionDetailSchema,
  SessionSummarySchema,
  buildBoard,
  foldSessionActivity,
  parseSessionEvent,
  sessionSlug,
  workerBranchName,
  type AgentDriverId,
  type Board,
  type ChecksState,
  type Mergeability,
  type ReviewState,
  type SessionDetail,
  type SessionEvent,
  type SessionStatus,
  type SessionSummary,
} from '@app/protocol';
import type { StatusTone } from '../../../../src/ui/tone.ts';
import { FIXTURE_NOW_MINUTES, fixtureId, fixtureTime } from './ids.ts';
import { project } from './project.ts';
import { reportFixtures } from './worker-reports.ts';
import { RICH_HISTORIES } from '../session/timeline/data.ts';

/*
 * Every object here goes through its protocol schema (`parse`), so the
 * schemas' defaults fill what the fixtures leave out and a protocol change
 * that breaks them fails here. Status and activity are folded from each
 * session's events with the protocol's own projection.
 */

/** Board column of a worker (the protocol's `BoardStage`); null when it is not on the board. */
export type V2Stage = 'building' | 'validating' | 'in_review' | 'ready';

/**
 * A worker session of SPEC.md's sample table: what the API returns for it
 * (`summary`, `events`), plus SPEC's table columns as written there, which the
 * tests check against the protocol's own derivation (`buildBoard`).
 */
export interface V2WorkerFixture {
  /** Short name in the title's parentheses (`elf-run`). */
  slug: string;
  /** Title, in French like the references. */
  title: string;
  /** Work branch as SPEC's table writes it (`summary.branch` is `ao/<branch>/root`), or null. */
  branch: string | null;
  /** Pull request number, or null. */
  pr: number | null;
  /** State label (`Working`, `Awaiting review`, ...), the protocol's `BOARD_STATE_INFO` label. */
  state: string;
  /** Board column, or null when the session is not on the board. */
  stage: V2Stage | null;
  /** Colour of the state: the tone of `BOARD_STATE_INFO` in the design's hues. */
  tone: StatusTone;
  /** Minutes since the last activity, for "7m" labels. */
  idleMinutes: number;
  /** What `GET /api/sessions` returns for it. */
  summary: SessionSummary;
  /** Its history, as the stream and `GET .../events` return it. */
  events: readonly SessionEvent[];
}

/** Pull request of a worker: number and the states the board reads. */
interface PullRequestInput {
  number: number;
  checks: ChecksState;
  review: ReviewState;
  mergeable: Mergeability;
  autoFixInProgress?: boolean;
}

/** A row of SPEC.md's table, and what the session does now. */
interface WorkerInput {
  slug: string;
  title: string;
  branch: string | null;
  pr: PullRequestInput | null;
  state: string;
  stage: V2Stage | null;
  tone: StatusTone;
  driver: AgentDriverId;
  /** Status the events must fold to (checked when the fixture is built). */
  status: SessionStatus;
  idleMinutes: number;
  /** A chat outside any project (not on the board). */
  projectless?: boolean;
  /** Minutes after the epoch at which it was archived (listed under "Archived sessions"). */
  archivedMinutes?: number;
}

/** What {@link historyOf} needs to know about a session. */
interface HistoryInput {
  slug: string;
  name: string;
  driver: AgentDriverId;
  status: SessionStatus;
  sandboxId: string;
  createdAt: string;
  /** Distinguishes the command ids of different sessions. */
  index: number;
}

/**
 * Builds and parses a session's events (schema defaults applied).
 *
 * @remarks
 * Every session is created, clones the project and starts its agent.
 * elf-run then has a turn in progress (French agent text, a tool call),
 * star-trails has one finished turn (inline code, two tool calls, token
 * usage), santa-badge and christmas-bauble have rich-timeline turns
 * (`timeline.ts`), toy-debug-port waits for a permission, other running
 * sessions have a prompt and a started turn; the rest stop there (ready).
 *
 * @param input - The session.
 * @returns The events, seq 1 upwards.
 */
function historyOf(input: HistoryInput): SessionEvent[] {
  const at = (seconds: number): string =>
    new Date(Date.parse(input.createdAt) + seconds * 1000).toISOString();
  const bodies: { type: string; payload: unknown; after: number }[] = [
    {
      type: 'session.created',
      after: 0,
      payload: {
        name: input.name,
        repoUrl: project.repoUrl,
        driver: input.driver,
        sandboxId: input.sandboxId,
      },
    },
    { type: 'workspace.cloning', after: 2, payload: { repoUrl: project.repoUrl } },
    {
      type: 'workspace.ready',
      after: 5,
      payload: { path: project.path, repoUrl: project.repoUrl, commit: '4f1c2ab' },
    },
    {
      type: 'session.ready',
      after: 6,
      payload: { workdir: project.path, driver: input.driver, runnerVersion: '0.1.0' },
    },
  ];
  const prompt = (text: string): void => {
    bodies.push(
      {
        type: 'user.message',
        after: 20,
        payload: { commandId: fixtureId(4, input.index), text },
      },
      { type: 'turn.started', after: 21, payload: { turnId: 'turn-1' } },
    );
  };
  const rich = RICH_HISTORIES[input.slug];
  if (input.slug === 'elf-run') {
    prompt(
      "Crée le challenge OSINT easy « footing de l'elfe » : une trace GPX autour du pôle Nord, le flag est le nom de la rue de départ.",
    );
    bodies.push(
      {
        type: 'assistant.delta',
        after: 40,
        payload: {
          turnId: 'turn-1',
          messageId: 'msg-1',
          text: "Je génère d'abord la trace GPX, puis j'écris le checker.",
        },
      },
      {
        type: 'tool.call',
        after: 55,
        payload: {
          turnId: 'turn-1',
          toolCallId: 'call-1',
          name: 'Bash',
          title: 'pnpm --filter elf-run test',
          kind: 'execute',
          input: { command: 'pnpm --filter elf-run test' },
        },
      },
      {
        type: 'tool.result',
        after: 58,
        payload: {
          turnId: 'turn-1',
          toolCallId: 'call-1',
          status: 'completed',
          output: '✓ flag accepted by checker (412 ms)',
        },
      },
      {
        type: 'assistant.delta',
        after: 64,
        payload: {
          turnId: 'turn-1',
          messageId: 'msg-2',
          text: "Le checker valide le flag. J'ai ajouté la trace GPX et le README du challenge, il reste à relire l'énoncé.",
        },
      },
    );
  } else if (input.slug === 'star-trails') {
    prompt(
      "Vérifie que le solveur retrouve la latitude à partir de la durée des traînées d'étoiles.",
    );
    bodies.push(
      {
        type: 'assistant.delta',
        after: 27,
        payload: {
          turnId: 'turn-1',
          messageId: 'msg-1',
          text: 'Je relis `solve.py` et je lance le checker sur la photo de référence.',
        },
      },
      {
        type: 'tool.call',
        after: 32,
        payload: {
          turnId: 'turn-1',
          toolCallId: 'call-1',
          name: 'Read',
          title: 'Read challenges/star-trails/solve.py',
          kind: 'read',
          input: { path: 'challenges/star-trails/solve.py' },
        },
      },
      {
        type: 'tool.result',
        after: 33,
        payload: {
          turnId: 'turn-1',
          toolCallId: 'call-1',
          status: 'completed',
          output: 'def latitude(trail_deg, minutes):\n    return trail_deg / (minutes * 0.25)\n',
        },
      },
      {
        type: 'tool.call',
        after: 38,
        payload: {
          turnId: 'turn-1',
          toolCallId: 'call-2',
          name: 'Bash',
          title: 'python3 solve.py --image trails.jpg',
          kind: 'execute',
          input: { command: 'python3 solve.py --image trails.jpg' },
        },
      },
      {
        type: 'tool.result',
        after: 60,
        payload: {
          turnId: 'turn-1',
          toolCallId: 'call-2',
          status: 'completed',
          output: 'trail: 31.4° over 126 min\nlatitude: 48.9° N (expected 48.9° N)\nOK\n',
        },
      },
      {
        type: 'assistant.delta',
        after: 66,
        payload: {
          turnId: 'turn-1',
          messageId: 'msg-2',
          text: 'Le solveur retrouve bien 48,9° N. La tolérance de `checker.py` (±0,5°) laisse passer une estimation à la main, ce qui convient pour un challenge multi.',
        },
      },
      {
        type: 'turn.completed',
        after: 72,
        payload: {
          turnId: 'turn-1',
          stopReason: 'end_turn',
          usage: { inputTokens: 18_420, outputTokens: 1_310 },
        },
      },
    );
  } else if (rich !== undefined) {
    // Rich-timeline chat blocks (plan, grouped calls, files changed, tasks): timeline.ts.
    bodies.push(...rich(input.index));
  } else if (input.status === 'waiting_permission') {
    prompt('Capture la sortie du port UART du jouet et propose un challenge easy.');
    bodies.push({
      type: 'permission.requested',
      after: 48,
      payload: {
        turnId: 'turn-1',
        requestId: 'perm-1',
        toolCallId: null,
        title: 'Ouvrir /dev/ttyUSB0 à 115200 bauds',
        description: 'Lecture seule, pendant 30 secondes.',
        options: [
          { optionId: 'allow', label: 'Autoriser', kind: 'allow_once' },
          { optionId: 'deny', label: 'Refuser', kind: 'reject_once' },
        ],
      },
    });
  } else if (input.status === 'running') {
    prompt(`Avance sur le challenge ${input.slug} et pousse la branche.`);
  }
  return bodies.map((body, index) =>
    parseSessionEvent({
      seq: index + 1,
      ts: at(body.after),
      type: body.type,
      payload: body.payload,
    }),
  );
}

/**
 * Builds a worker fixture from its row of SPEC.md's table.
 *
 * @param index - Position in the table, from 1.
 * @param input - The row.
 * @returns The fixture.
 * @throws Error when the events do not fold to the row's status (a protocol
 *   change in the status projection).
 */
function worker(index: number, input: WorkerInput): V2WorkerFixture {
  const { driver, status: expected, pr, projectless = false, archivedMinutes, ...board } = input;
  const id = fixtureId(2, index);
  const sandboxId = fixtureId(3, index);
  const createdAt = fixtureTime(index * 3);
  const updatedAt = fixtureTime(FIXTURE_NOW_MINUTES - input.idleMinutes);
  // The session name gives the branch slug (sessionSlug); the title is what lists show.
  const name = input.branch ?? input.title;
  const events = historyOf({
    slug: input.slug,
    name,
    driver,
    status: expected,
    sandboxId,
    createdAt,
    index,
  });
  const latestWorkerReport = input.slug === 'elf-run' ? reportFixtures[0] : undefined;
  const { status, activity } = foldSessionActivity(events);
  if (status !== expected) {
    throw new Error(`V2 fixture ${input.slug}: events fold to ${status}, expected ${expected}`);
  }
  const summary = SessionSummarySchema.parse({
    id,
    name,
    status,
    driver,
    repoUrl: project.repoUrl,
    sandboxId,
    lastSeq: events.length,
    createdAt,
    updatedAt,
    projectId: projectless ? null : project.id,
    parentSessionId: input.slug === 'elf-run' ? fixtureId(2, 700) : null,
    title: input.branch === null ? null : input.title,
    branch:
      input.branch === null ? null : workerBranchName(project.branchPrefix, sessionSlug(name)),
    activity,
    latestWorkerReport,
    lastActivityAt: updatedAt,
    archivedAt: archivedMinutes === undefined ? null : fixtureTime(archivedMinutes),
    pullRequest:
      pr === null
        ? null
        : {
            number: pr.number,
            url: `https://git.example.com/you/cctf-2/pull/${pr.number}`,
            state: 'open',
            checks: pr.checks,
            review: pr.review,
            mergeable: pr.mergeable,
            autoFixInProgress: pr.autoFixInProgress,
          },
  });
  return { ...board, pr: pr?.number ?? null, summary, events };
}

/** The worker sessions of SPEC.md's table, in table order. */
export const workers: readonly V2WorkerFixture[] = [
  worker(1, {
    slug: 'elf-run',
    title: "OSINT easy : footing de l'elfe en GPX (elf-run)",
    branch: 'elf-run',
    pr: null,
    state: 'Working',
    stage: 'building',
    tone: 'blue',
    driver: 'claude-code',
    status: 'running',
    idleMinutes: 0,
  }),
  worker(2, {
    slug: 'star-trails',
    title: "OSINT multi : traînées d'étoiles, durée et latitude (star-trails)",
    branch: 'star-trails',
    pr: { number: 96, checks: 'passing', review: 'required', mergeable: 'mergeable' },
    state: 'Awaiting review',
    stage: 'in_review',
    tone: 'orange',
    driver: 'codex',
    status: 'ready',
    idleMinutes: 12,
  }),
  worker(3, {
    slug: 'christmas-bauble',
    title: 'Forensics medium : reflet dans la boule de Noël (christmas-bauble)',
    branch: 'christmas-bauble',
    pr: { number: 94, checks: 'passing', review: 'approved', mergeable: 'mergeable' },
    state: 'Approved',
    stage: 'ready',
    tone: 'green',
    driver: 'claude-code',
    status: 'ready',
    idleMinutes: 60,
  }),
  worker(4, {
    slug: 'cropped-out',
    title: 'Stego multi : recadrage raté, EXIF et aCropalypse (cropped-out)',
    branch: 'cropped-stego',
    pr: null,
    state: 'Working',
    stage: 'building',
    tone: 'blue',
    driver: 'codex',
    status: 'running',
    idleMinutes: 1,
  }),
  worker(5, {
    slug: 'speed-trap',
    title: 'OSINT multi : radar et plaque floutée (speed-trap)',
    branch: 'speed-trap',
    pr: { number: 95, checks: 'pending', review: 'required', mergeable: 'unknown' },
    state: 'Checks running',
    stage: 'in_review',
    tone: 'idle',
    driver: 'codex',
    status: 'ready',
    idleMinutes: 4,
  }),
  worker(6, {
    slug: 'reindeer-tracker',
    title: 'IoT multi : broker MQTT des rennes (reindeer-tracker)',
    branch: 'iot-mqtt-chal',
    pr: {
      number: 90,
      checks: 'failing',
      review: 'none',
      mergeable: 'mergeable',
      autoFixInProgress: true,
    },
    state: 'Fixing CI failures',
    stage: 'validating',
    tone: 'pink',
    driver: 'claude-code',
    status: 'running',
    idleMinutes: 2,
  }),
  worker(7, {
    slug: 'santa-badge',
    title: 'IoT hard : analyse de consommation AES (santa-badge)',
    branch: 'santa-badge-cpa',
    pr: null,
    state: 'Working',
    stage: 'building',
    tone: 'blue',
    driver: 'claude-code',
    status: 'running',
    idleMinutes: 5,
  }),
  worker(8, {
    slug: 'toy-debug-port',
    title: 'IoT easy : port de debug UART (toy-debug-port)',
    branch: 'uart-capture',
    pr: null,
    state: 'Needs your input',
    stage: 'building',
    tone: 'orange',
    driver: 'codex',
    status: 'waiting_permission',
    idleMinutes: 2,
  }),
  worker(9, {
    slug: 'sleigh-bus',
    title: 'IoT multi : bus CAN du traîneau (sleigh-bus)',
    branch: 'challenge-ideas',
    pr: { number: 87, checks: 'passing', review: 'required', mergeable: 'mergeable' },
    state: 'Awaiting review',
    stage: 'in_review',
    tone: 'orange',
    driver: 'claude-code',
    status: 'ready',
    idleMinutes: 35,
  }),
  worker(10, {
    slug: 'challenge-list',
    title: 'Liste des challenges',
    branch: null,
    pr: null,
    state: 'Idle',
    stage: null,
    tone: 'idle',
    driver: 'claude-code',
    status: 'ready',
    idleMinutes: 90,
    projectless: true,
  }),
];

/**
 * Archived sessions (`GET /api/sessions?archived=true`): one finished cctf-2
 * worker, the "Archived sessions 1" of the navigation preview. Archiving does
 * not stop a session, so it is idle.
 */
export const archivedWorkers: readonly V2WorkerFixture[] = [
  worker(11, {
    slug: 'gift-wrap',
    title: 'Crypto easy : papier cadeau XOR (gift-wrap)',
    branch: 'gift-wrap',
    pr: null,
    state: 'Idle',
    stage: null,
    tone: 'idle',
    driver: 'claude-code',
    status: 'ready',
    idleMinutes: 50,
    archivedMinutes: 75,
  }),
];

/** The cctf-2 board, as `GET /api/projects/:id/board` returns it (built by the protocol). */
export const board: Board = BoardSchema.parse(
  buildBoard(
    project.id,
    workers.map((fixture) => fixture.summary),
  ),
);

/**
 * Finds a worker, archived or not, by slug.
 *
 * @param slug - Short name, such as `elf-run`.
 * @returns The worker.
 * @throws Error when no worker has that slug (a typo in a test or shot).
 */
export function workerBySlug(slug: string): V2WorkerFixture {
  const found = [...workers, ...archivedWorkers].find((candidate) => candidate.slug === slug);
  if (found === undefined) throw new Error(`No V2 worker fixture "${slug}"`);
  return found;
}

/**
 * What `GET /api/sessions/:id` returns for a worker: the summary and a
 * running Docker sandbox.
 *
 * @param fixture - The worker.
 * @returns The session detail.
 */
export function sessionDetail(fixture: V2WorkerFixture): SessionDetail {
  const { summary } = fixture;
  return SessionDetailSchema.parse({
    ...summary,
    sandbox: {
      id: summary.sandboxId,
      status: 'running',
      provider: 'docker',
      providerRef: `orch-sbx-${fixture.slug}`,
      runnerConnected: true,
      statusReason: null,
      createdAt: summary.createdAt,
      updatedAt: summary.updatedAt,
    },
  });
}

/**
 * The history of a worker, as the stream and `GET .../events` return it.
 *
 * @param fixture - The worker.
 * @returns Events sorted by seq; the last seq equals `summary.lastSeq`.
 */
export function sessionEvents(fixture: V2WorkerFixture): SessionEvent[] {
  return [...fixture.events];
}

/**
 * Route of a fixture session's page.
 *
 * @param slug - Fixture slug (`elf-run`).
 * @returns The path.
 */
export function fixtureSessionPath(slug: string): string {
  return `/sessions/${workerBySlug(slug).summary.id}`;
}
