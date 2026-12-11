import type {
  AgentDriverId,
  ChecksState,
  Mergeability,
  ReviewState,
  SessionActivity,
  SessionDetail,
  SessionEvent,
  SessionStatus,
  SessionSummary,
} from '@app/protocol';
import type { StatusTone } from '../../../src/ui/tone.ts';
import { FIXTURE_NOW_MINUTES, fixtureId, fixtureTime } from './ids.ts';
import { project } from './project.ts';

/** Board column of a worker (the protocol's `BoardStage`); null when it is not on the board. */
export type V2Stage = 'building' | 'validating' | 'in_review' | 'ready';

/**
 * A worker session of SPEC.md's sample table: what the API returns for it
 * (`summary`), plus SPEC's table columns as written there, which the tests
 * check against the protocol's own derivation (`deriveBoardPlacement`).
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
}

/** Pull request of a worker: number and the states the board reads. */
interface PullRequestInput {
  number: number;
  checks: ChecksState;
  review: ReviewState;
  mergeable: Mergeability;
  autoFixInProgress?: boolean;
}

/** Inputs of {@link worker}. */
interface WorkerInput {
  slug: string;
  title: string;
  branch: string | null;
  pr: PullRequestInput | null;
  state: string;
  stage: V2Stage | null;
  tone: StatusTone;
  driver: AgentDriverId;
  status: SessionStatus;
  idleMinutes: number;
  /** A chat outside any project (not on the board). */
  projectless?: boolean;
}

/** Activity the server stores with each status these fixtures use. */
const ACTIVITY: Partial<Record<SessionStatus, SessionActivity>> = {
  running: 'working',
  waiting_permission: 'needs_input',
  ready: 'idle',
};

/** Last seq of a session with only its opening events. */
const OPENING_LAST_SEQ = 4;
/** Last seq of a working session with only a prompt and a turn start after them. */
const WORKING_LAST_SEQ = 6;
/** Last seq of elf-run: a turn in progress, French agent text. */
const ELF_RUN_LAST_SEQ = 10;
/** Last seq of toy-debug-port: waiting for a permission answer. */
const UART_LAST_SEQ = 7;

/**
 * Last seq {@link sessionEvents} returns for a session, so the summary's
 * `lastSeq` matches the stream.
 */
const LAST_SEQ: Record<string, number> = {
  'elf-run': ELF_RUN_LAST_SEQ,
  'toy-debug-port': UART_LAST_SEQ,
};

/**
 * Builds a worker fixture.
 *
 * @param index - Position in SPEC.md's table, from 1.
 * @param input - Table row.
 * @returns The fixture.
 */
function worker(index: number, input: WorkerInput): V2WorkerFixture {
  const { driver, status, pr, projectless = false, ...board } = input;
  const updatedAt = fixtureTime(FIXTURE_NOW_MINUTES - input.idleMinutes);
  return {
    ...board,
    pr: pr?.number ?? null,
    summary: {
      id: fixtureId(2, index),
      // The session name gives the branch slug (sessionSlug); the title is what lists show.
      name: input.branch ?? input.title,
      status,
      driver,
      repoUrl: project.repoUrl,
      sandboxId: fixtureId(3, index),
      lastSeq: LAST_SEQ[input.slug] ?? (status === 'running' ? WORKING_LAST_SEQ : OPENING_LAST_SEQ),
      createdAt: fixtureTime(index * 3),
      updatedAt,
      projectId: projectless ? null : project.id,
      role: 'worker',
      title: input.branch === null ? null : input.title,
      branch: input.branch === null ? null : `${project.branchPrefix}/${input.branch}/root`,
      parentSessionId: null,
      pinnedAt: null,
      archivedAt: null,
      model: null,
      effort: null,
      approvalMode: 'approve_for_me',
      activity: ACTIVITY[status] ?? 'idle',
      lastActivityAt: updatedAt,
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
              autoFixInProgress: pr.autoFixInProgress ?? false,
            },
    },
  };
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
 * Finds a worker by slug.
 *
 * @param slug - Short name, such as `elf-run`.
 * @returns The worker.
 * @throws Error when no worker has that slug (a typo in a test or shot).
 */
export function workerBySlug(slug: string): V2WorkerFixture {
  const found = workers.find((candidate) => candidate.slug === slug);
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
  return {
    ...summary,
    sandbox: {
      id: summary.sandboxId ?? fixtureId(3, 0),
      status: 'running',
      provider: 'docker',
      providerRef: `orch-sbx-${fixture.slug}`,
      runnerConnected: true,
      statusReason: null,
      createdAt: summary.createdAt,
      updatedAt: summary.updatedAt,
    },
  };
}

/**
 * The opening events every session has: created, workspace ready, runner ready.
 *
 * @param fixture - The worker.
 * @returns Events with seq 1 to {@link OPENING_LAST_SEQ}.
 */
function openingEvents(fixture: V2WorkerFixture): SessionEvent[] {
  const { summary } = fixture;
  const at = (seconds: number): string =>
    new Date(Date.parse(summary.createdAt) + seconds * 1000).toISOString();
  return [
    {
      seq: 1,
      ts: at(0),
      type: 'session.created',
      payload: {
        name: summary.name,
        repoUrl: summary.repoUrl,
        driver: summary.driver,
        sandboxId: summary.sandboxId ?? fixtureId(3, 0),
      },
    },
    { seq: 2, ts: at(2), type: 'workspace.cloning', payload: { repoUrl: project.repoUrl } },
    {
      seq: 3,
      ts: at(5),
      type: 'workspace.ready',
      payload: { path: project.path, repoUrl: project.repoUrl, commit: '4f1c2ab' },
    },
    {
      seq: 4,
      ts: at(6),
      type: 'session.ready',
      payload: { workdir: project.path, driver: summary.driver, runnerVersion: '0.1.0' },
    },
  ];
}

/**
 * The history of a worker, as the stream and `GET .../events` return it.
 * elf-run has a turn in progress, toy-debug-port waits for a permission,
 * other working sessions have a prompt and a started turn, the rest only
 * their opening events. The summary's status is the projection of this log.
 *
 * @param fixture - The worker.
 * @returns Events sorted by seq; the last seq equals `summary.lastSeq`.
 */
export function sessionEvents(fixture: V2WorkerFixture): SessionEvent[] {
  const opening = openingEvents(fixture);
  const at = (seconds: number): string =>
    new Date(Date.parse(fixture.summary.createdAt) + seconds * 1000).toISOString();
  if (fixture.slug === 'elf-run') {
    return [
      ...opening,
      {
        seq: 5,
        ts: at(30),
        type: 'user.message',
        payload: {
          commandId: fixtureId(4, 1),
          text: "Crée le challenge OSINT easy « footing de l'elfe » : une trace GPX autour du pôle Nord, le flag est le nom de la rue de départ.",
        },
      },
      { seq: 6, ts: at(31), type: 'turn.started', payload: { turnId: 'turn-1' } },
      {
        seq: 7,
        ts: at(40),
        type: 'assistant.delta',
        payload: {
          turnId: 'turn-1',
          messageId: 'msg-1',
          text: "Je génère d'abord la trace GPX, puis j'écris le checker.",
        },
      },
      {
        seq: 8,
        ts: at(55),
        type: 'tool.call',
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
        seq: 9,
        ts: at(58),
        type: 'tool.result',
        payload: {
          turnId: 'turn-1',
          toolCallId: 'call-1',
          status: 'completed',
          output: '✓ flag accepted by checker (412 ms)',
          truncated: false,
          blobKey: null,
        },
      },
      {
        seq: ELF_RUN_LAST_SEQ,
        ts: at(64),
        type: 'assistant.delta',
        payload: {
          turnId: 'turn-1',
          messageId: 'msg-2',
          text: "Le checker valide le flag. J'ai ajouté la trace GPX et le README du challenge, il reste à relire l'énoncé.",
        },
      },
    ];
  }
  if (fixture.slug === 'toy-debug-port') {
    return [
      ...opening,
      {
        seq: 5,
        ts: at(20),
        type: 'user.message',
        payload: {
          commandId: fixtureId(4, 2),
          text: 'Capture la sortie du port UART du jouet et propose un challenge easy.',
        },
      },
      { seq: 6, ts: at(21), type: 'turn.started', payload: { turnId: 'turn-1' } },
      {
        seq: UART_LAST_SEQ,
        ts: at(48),
        type: 'permission.requested',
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
      },
    ];
  }
  if (fixture.summary.status === 'running') {
    return [
      ...opening,
      {
        seq: 5,
        ts: at(20),
        type: 'user.message',
        payload: {
          commandId: fixtureId(4, 100 + parseInt(fixture.summary.id.slice(-12), 16)),
          text: `Avance sur le challenge ${fixture.slug} et pousse la branche.`,
        },
      },
      { seq: WORKING_LAST_SEQ, ts: at(21), type: 'turn.started', payload: { turnId: 'turn-1' } },
    ];
  }
  return opening;
}
