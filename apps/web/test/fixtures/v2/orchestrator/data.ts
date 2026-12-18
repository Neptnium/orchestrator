import {
  DEFAULT_ORCHESTRATOR_SUGGESTIONS,
  OrchestratorHomeSchema,
  SessionDetailSchema,
  foldSessionActivity,
  parseSessionEvent,
  sessionDisplayTitle,
  type AgentDriverId,
  type OrchestratorHome,
  type SessionDetail,
  type SessionEvent,
  type SessionRole,
  type SessionStatus,
  type SessionSummary,
} from '@app/protocol';
import { FIXTURE_NOW_MINUTES, fixtureId, fixtureTime } from '../shared/ids.ts';
import { project } from '../shared/project.ts';
import { workerBySlug, type V2WorkerFixture } from '../shared/sessions.ts';
import { reportFixtures } from '../shared/worker-reports.ts';

/*
 * The cctf-2 orchestrator (V2OrchestratorHome.html, V2OrchestratorChat.html)
 * and a worker it talks to (V2Conversation.html, V2MobileSession.html).
 * Like the composer's sessions, these are served by the mock API but are not
 * rows of SPEC.md's table: the shared project stream does not list them, so
 * the sidebar and the board stay as the other features draw them. The
 * workers the orchestrator spawned are SPEC's own rows, so their states come
 * live from the shared cctf-2 stream; one archived and one deleted worker
 * give the rows that left it. Everything goes through the protocol's schemas.
 */

/** The live orchestrator session of cctf-2 (the chat). */
export const ORCHESTRATOR_SESSION_ID = fixtureId(2, 700);

/** The orchestrator session `POST /api/projects/:id/orchestrator` creates from the home. */
export const STARTED_ORCHESTRATOR_ID = fixtureId(2, 701);

/** A speed-trap worker whose chat has two messages of the orchestrator. */
export const MESSAGED_WORKER_ID = fixtureId(2, 702);

/** A worker the orchestrator spawned whose first prompt its runner refused (a failed start). */
export const FAILED_WORKER_ID = fixtureId(2, 703);

/** A worker the orchestrator spawned and the user deleted since (`GET` answers 404). */
export const REMOVED_WORKER_ID = fixtureId(2, 799);

/** Command id of the first prompt the home sends (`POST .../prompts`). */
export const FIRST_PROMPT_COMMAND_ID = fixtureId(4, 3099);

/** The orchestrator's tools, as Claude Code reports an MCP tool's title. */
const TOOL = (op: string): string => `mcp__orchestrator__${op}`;

/** An event before parsing: its type, payload, and minutes after the session started. */
interface Body {
  type: string;
  payload: unknown;
  /** Seconds after the session was created. */
  at: number;
}

/** What {@link fixtureSession} builds a session from. */
interface SessionInput {
  /** Index of its ids (`fixtureId(2, index)`). */
  index: number;
  /** Short name. */
  name: string;
  /** Title lists show, or null. */
  title: string | null;
  role: SessionRole;
  driver: AgentDriverId;
  /** Status the events must fold to. */
  status: SessionStatus;
  /** Minutes after the fixtures' epoch it was created at. */
  createdMinutes: number;
  /** Events after `session.ready` (none for a session still provisioning). */
  history: Body[];
  /** Fields of the summary the events do not give. */
  summary?: Partial<SessionSummary>;
  /** Stop after `session.created`: the sandbox is still starting. */
  provisioning?: boolean;
  /** The sandbox was released (a failed start): stopped, no runner. */
  released?: boolean;
}

/** A fixture session: what the API and the stream return for it. */
export interface OrchestratorSessionFixture {
  /** `GET /api/sessions/:id`, and the stream's `status` frame. */
  detail: SessionDetail;
  /** Its history. */
  events: readonly SessionEvent[];
}

/**
 * Builds a session: its events (parsed, seq from 1), its detail (status and
 * activity folded from the events and checked).
 *
 * @param input - The session.
 * @returns The fixture.
 * @throws Error when the events do not fold to the expected status.
 */
function fixtureSession(input: SessionInput): OrchestratorSessionFixture {
  const id = fixtureId(2, input.index);
  const sandboxId = fixtureId(3, input.index);
  const start = Date.parse(fixtureTime(input.createdMinutes));
  const at = (seconds: number): string => new Date(start + seconds * 1000).toISOString();
  const settings = { model: 'opus-5.5', effort: 'xhigh', approvalMode: 'auto' } as const;
  const bodies: Body[] = [
    {
      type: 'session.created',
      at: 0,
      payload: {
        name: input.name,
        repoUrl: project.repoUrl,
        driver: input.driver,
        sandboxId,
        ...settings,
      },
    },
  ];
  if (input.provisioning !== true) {
    bodies.push(
      { type: 'workspace.cloning', at: 2, payload: { repoUrl: project.repoUrl } },
      {
        type: 'workspace.ready',
        at: 5,
        payload: { path: project.path, repoUrl: project.repoUrl, commit: '4f1c2ab' },
      },
      {
        type: 'session.ready',
        at: 6,
        payload: { workdir: project.path, driver: input.driver, runnerVersion: '0.1.0' },
      },
      ...input.history,
    );
  }
  const events = bodies.map((body, index) =>
    parseSessionEvent({ seq: index + 1, ts: at(body.at), type: body.type, payload: body.payload }),
  );
  const { status, activity } = foldSessionActivity(events);
  if (status !== input.status) {
    throw new Error(`Orchestrator fixture ${input.name}: events fold to ${status}`);
  }
  const last = events.at(-1)?.ts ?? at(0);
  const detail = SessionDetailSchema.parse({
    id,
    name: input.name,
    status,
    driver: input.driver,
    repoUrl: project.repoUrl,
    sandboxId,
    lastSeq: events.length,
    createdAt: at(0),
    updatedAt: last,
    projectId: project.id,
    role: input.role,
    title: input.title,
    ...settings,
    activity,
    lastActivityAt: last,
    ...input.summary,
    sandbox: {
      id: sandboxId,
      status:
        input.provisioning === true ? 'starting' : input.released === true ? 'stopped' : 'running',
      provider: 'docker',
      providerRef: `orch-sbx-${input.name}`,
      runnerConnected: input.provisioning !== true && input.released !== true,
      statusReason: null,
      createdAt: at(0),
      updatedAt: last,
    },
  });
  return { detail, events };
}

/**
 * A `create_worker` call, its result and the `worker.spawned` its runner
 * wrote: one worker of a "Spawned N agents" block.
 *
 * @param turnId - The turn.
 * @param callId - The tool call.
 * @param at - Seconds after the session started.
 * @param worker - Id, title, driver and branch of the worker.
 * @param streamed - The agent completed the call's input after it started:
 *   a `tool.updated` carries it (which makes the log a rich-timeline one).
 * @returns The events.
 */
function spawn(
  turnId: string,
  callId: string,
  at: number,
  worker: { id: string; title: string; driver: AgentDriverId; branch: string | null },
  streamed = false,
): Body[] {
  const input = { title: worker.title, prompt: `Crée le challenge « ${worker.title} ».` };
  return [
    {
      type: 'tool.call',
      at,
      payload: {
        turnId,
        toolCallId: callId,
        name: 'other',
        title: TOOL('create_worker'),
        kind: 'other',
        input: streamed ? {} : input,
      },
    },
    ...(streamed
      ? [{ type: 'tool.updated', at: at + 1, payload: { turnId, toolCallId: callId, input } }]
      : []),
    {
      type: 'tool.result',
      at: at + 2,
      payload: {
        turnId,
        toolCallId: callId,
        status: 'completed',
        output: `Worker ${worker.id} créé sur ${worker.branch ?? 'sa branche'}.`,
      },
    },
    {
      type: 'worker.spawned',
      at: at + 2,
      payload: {
        requestId: fixtureId(7, Number.parseInt(callId.replace(/\D/g, ''), 10) + 300),
        turnId,
        toolCallId: callId,
        workerSessionId: worker.id,
        title: worker.title,
        driver: worker.driver,
        model: null,
        effort: null,
        approvalMode: 'auto',
        branch: worker.branch,
      },
    },
  ];
}

/**
 * The spawned worker of a SPEC row: id, title, driver and branch.
 *
 * @param slug - The row's slug.
 * @returns What `spawn` needs.
 */
function sample(slug: string): {
  id: string;
  title: string;
  driver: AgentDriverId;
  branch: string | null;
} {
  const { summary }: V2WorkerFixture = workerBySlug(slug);
  return {
    id: summary.id,
    title: sessionDisplayTitle(summary),
    driver: summary.driver,
    branch: summary.branch,
  };
}

/** The worker's title the user deleted. */
const REMOVED_TITLE = "Crypto easy : calendrier de l'Avent chiffré (advent-cipher)";

/** Title of the worker whose start failed. */
const FAILED_TITLE = 'Crypto medium : coffre-fort du traîneau (sleigh-vault)';

/**
 * The cctf-2 orchestrator, working (V2OrchestratorChat.html):
 * - turn 1 (folded): three workers spawned, now "Needs your input"
 *   (toy-debug-port), "Archived" (gift-wrap) and "Removed" (deleted);
 * - a notice that toy-debug-port waits for the user, and the agent's answer;
 * - turn 3, running: it lists the workers, then spawns three more, now
 *   "Awaiting review" (star-trails), "Approved" (christmas-bauble) and
 *   "Working" (elf-run).
 */
export const orchestratorSession: OrchestratorSessionFixture = fixtureSession({
  index: 700,
  name: 'orchestrator',
  title: null,
  role: 'orchestrator',
  driver: 'claude-code',
  status: 'running',
  createdMinutes: FIXTURE_NOW_MINUTES - 50,
  history: [
    {
      type: 'user.message',
      at: 30,
      payload: {
        commandId: fixtureId(4, 3001),
        text: "Prépare trois challenges : le port de debug UART du jouet, le papier cadeau XOR et le calendrier de l'Avent chiffré.",
      },
    },
    { type: 'turn.started', at: 31, payload: { turnId: 'turn-1', commandId: fixtureId(4, 3001) } },
    {
      type: 'assistant.delta',
      at: 40,
      payload: {
        turnId: 'turn-1',
        messageId: 'msg-1',
        text: 'Je lance un worker par challenge, chacun sur sa propre branche.',
      },
    },
    ...spawn('turn-1', 'call-1', 45, sample('toy-debug-port'), true),
    ...spawn('turn-1', 'call-2', 48, sample('gift-wrap')),
    ...spawn('turn-1', 'call-3', 52, {
      id: REMOVED_WORKER_ID,
      title: REMOVED_TITLE,
      driver: 'claude-code',
      branch: 'ao/advent-cipher/root',
    }),
    ...spawn('turn-1', 'call-8', 55, {
      id: FAILED_WORKER_ID,
      title: FAILED_TITLE,
      driver: 'codex',
      branch: 'ao/sleigh-vault/root',
    }),
    {
      type: 'assistant.delta',
      at: 60,
      payload: {
        turnId: 'turn-1',
        messageId: 'msg-2',
        text: 'Les quatre workers démarrent. Je te préviens dès que l’un d’eux a besoin de toi.',
      },
    },
    {
      type: 'turn.completed',
      at: 62,
      payload: {
        turnId: 'turn-1',
        stopReason: 'end_turn',
        usage: { inputTokens: 21_480, outputTokens: 1_920 },
      },
    },
    {
      // The worker's runner refused its first prompt: a failed start (docs/protocol.md "Worker start").
      type: 'user.message',
      at: 120,
      payload: {
        commandId: fixtureId(4, 3004),
        text: `Le premier prompt du worker « ${FAILED_TITLE} » a échoué : son runner n'accepte pas les messages de l'orchestrateur.`,
        source: {
          kind: 'worker_waiting',
          sessionId: FAILED_WORKER_ID,
          title: FAILED_TITLE,
          reason: 'failed',
          notificationId: null,
        },
      },
    },
    { type: 'turn.started', at: 121, payload: { turnId: 'turn-2', commandId: fixtureId(4, 3004) } },
    {
      type: 'assistant.delta',
      at: 126,
      payload: {
        turnId: 'turn-2',
        messageId: 'msg-1',
        text: "sleigh-vault n'a pas démarré : son runner a refusé mon premier message. Je le relance avec un autre agent si tu veux.",
      },
    },
    {
      type: 'turn.completed',
      at: 128,
      payload: { turnId: 'turn-2', stopReason: 'end_turn', usage: null },
    },
    {
      type: 'user.message',
      at: 600,
      payload: {
        commandId: fixtureId(4, 3002),
        text: "Le worker « IoT easy : port de debug UART (toy-debug-port) » attend l'accord de l'utilisateur.",
        source: {
          kind: 'worker_waiting',
          sessionId: workerBySlug('toy-debug-port').summary.id,
          title: 'IoT easy : port de debug UART (toy-debug-port)',
          reason: 'needs_input',
          notificationId: null,
        },
      },
    },
    { type: 'turn.started', at: 601, payload: { turnId: 'turn-3', commandId: fixtureId(4, 3002) } },
    {
      type: 'assistant.delta',
      at: 606,
      payload: {
        turnId: 'turn-3',
        messageId: 'msg-1',
        text: 'toy-debug-port veut ouvrir `/dev/ttyUSB0` : c’est à toi de répondre à sa demande d’autorisation, je ne peux pas le faire à ta place.',
      },
    },
    {
      type: 'turn.completed',
      at: 608,
      payload: { turnId: 'turn-3', stopReason: 'end_turn', usage: null },
    },
    {
      type: 'user.message',
      at: 2400,
      payload: {
        commandId: fixtureId(4, 3003),
        text: "les traînées d'étoiles, la boule de Noël et le footing de l'elfe",
      },
    },
    {
      type: 'turn.started',
      at: 2401,
      payload: { turnId: 'turn-4', commandId: fixtureId(4, 3003) },
    },
    {
      type: 'assistant.delta',
      at: 2410,
      payload: {
        turnId: 'turn-4',
        messageId: 'msg-1',
        text: "Je vérifie l'état des workers avant d'en lancer trois de plus.",
      },
    },
    {
      type: 'tool.call',
      at: 2412,
      payload: {
        turnId: 'turn-4',
        toolCallId: 'call-4',
        name: 'other',
        title: TOOL('list_workers'),
        kind: 'other',
        input: { includeArchived: false },
      },
    },
    {
      type: 'tool.result',
      at: 2413,
      payload: {
        turnId: 'turn-4',
        toolCallId: 'call-4',
        status: 'completed',
        output: '9 workers: 4 working, 3 in review, 1 ready, 1 waiting for the user.',
      },
    },
    {
      type: 'assistant.delta',
      at: 2420,
      payload: {
        turnId: 'turn-4',
        messageId: 'msg-2',
        text: "Je lance les trois workers : traînées d'étoiles, boule de Noël et footing de l'elfe.",
      },
    },
    ...spawn('turn-4', 'call-5', 2425, sample('star-trails')),
    ...spawn('turn-4', 'call-6', 2430, sample('christmas-bauble')),
    ...spawn('turn-4', 'call-7', 2435, sample('elf-run')),
    {
      type: 'assistant.delta',
      at: 2450,
      payload: {
        turnId: 'turn-4',
        messageId: 'msg-3',
        text: "Les trois workers tournent, chacun sur sa propre branche. Traînées d'étoiles avait déjà un brouillon solide : la PR #96 est ouverte et attend ta review. Je te préviens dès que l'un d'eux a besoin de toi ou qu'une CI passe au vert.",
      },
    },
  ],
});

/** The orchestrator session the home creates: its sandbox is still starting. */
export const startedOrchestratorSession: OrchestratorSessionFixture = fixtureSession({
  index: 701,
  name: 'orchestrator',
  title: null,
  role: 'orchestrator',
  driver: 'claude-code',
  status: 'provisioning',
  createdMinutes: FIXTURE_NOW_MINUTES,
  history: [],
  provisioning: true,
});

/** The orchestrator's long message (V2Conversation.html), folded under "Show more". */
export const LONG_ORCHESTRATOR_MESSAGE = [
  "L'utilisateur a décidé : 3 essais maximum pour les flags issus d'une mesure. Correctif à faire sur la PR #95 :",
  '',
  '1. Dans `osint_multi_speed-trap_qr/challenge.toml`, ajoute au bloc 2 (Speed Trap 2/3: The Speed) une section `[challenge.limits]` avec `submissions = 3`, et un commentaire qui explique pourquoi. Fais comme la PR #96, sur la branche de la PR.',
  '2. Mets à jour `README.2.md` et `WRITEUP.md` pour dire que ce flag est limité à 3 essais.',
  '3. Relance `python3 tools/gzctf.py check` avant de pousser, puis envoie-moi le rapport.',
].join('\n');

/**
 * A speed-trap worker the orchestrator created and messaged
 * (V2MobileSession.html): its first prompt and a later message are the
 * orchestrator's; it works on the second.
 */
export const messagedWorkerSession: OrchestratorSessionFixture = fixtureSession({
  index: 702,
  name: 'speed-trap',
  title: 'OSINT multi : radar et plaque floutée (speed-trap)',
  role: 'worker',
  driver: 'claude-code',
  status: 'running',
  createdMinutes: FIXTURE_NOW_MINUTES - 45,
  summary: {
    parentSessionId: ORCHESTRATOR_SESSION_ID,
    latestWorkerReport: reportFixtures.find(({ state }) => state === 'waiting'),
    branch: workerBySlug('speed-trap').summary.branch,
    pullRequest: workerBySlug('speed-trap').summary.pullRequest,
  },
  history: [
    {
      type: 'user.message',
      at: 20,
      payload: {
        commandId: fixtureId(4, 3011),
        text: 'Crée le challenge OSINT multi « radar et plaque floutée » : une photo de radar, trois flags (lieu, vitesse, plaque).',
        source: { kind: 'orchestrator', sessionId: ORCHESTRATOR_SESSION_ID },
      },
    },
    { type: 'turn.started', at: 21, payload: { turnId: 'turn-1', commandId: fixtureId(4, 3011) } },
    {
      type: 'assistant.delta',
      at: 600,
      payload: {
        turnId: 'turn-1',
        messageId: 'msg-1',
        text: 'Le challenge est prêt et la PR #95 est ouverte. Les checks tournent encore.',
      },
    },
    {
      type: 'turn.completed',
      at: 602,
      payload: { turnId: 'turn-1', stopReason: 'end_turn', usage: null },
    },
    {
      type: 'user.message',
      at: 2400,
      payload: {
        commandId: fixtureId(4, 3012),
        text: LONG_ORCHESTRATOR_MESSAGE,
        source: { kind: 'orchestrator', sessionId: ORCHESTRATOR_SESSION_ID },
      },
    },
    {
      type: 'turn.started',
      at: 2401,
      payload: { turnId: 'turn-2', commandId: fixtureId(4, 3012) },
    },
    {
      type: 'assistant.delta',
      at: 2410,
      payload: {
        turnId: 'turn-2',
        messageId: 'msg-1',
        text: "C'est noté. J'ajoute la limite dans `challenge.toml` et je relance `gzctf.py check` avant de pousser.",
      },
    },
    {
      type: 'plan.updated',
      at: 2412,
      payload: {
        turnId: 'turn-2',
        planId: 'plan-1',
        explanation: null,
        entries: [
          { content: 'Ajouter la limite au bloc 2', status: 'completed', priority: 'medium' },
          { content: 'Mettre à jour README et WRITEUP', status: 'completed', priority: 'medium' },
          { content: 'Lancer gzctf.py check', status: 'in_progress', priority: 'medium' },
          { content: 'Pousser le correctif sur la PR #95', status: 'pending', priority: 'medium' },
          {
            content: "Envoyer le rapport à l'orchestrateur",
            status: 'pending',
            priority: 'medium',
          },
        ],
      },
    },
  ],
});

/**
 * The worker whose start failed: its runner refused the orchestrator's first
 * prompt, so the server failed the session (`protocol_error`) and released
 * its sandbox.
 */
export const failedWorkerSession: OrchestratorSessionFixture = fixtureSession({
  index: 703,
  name: 'sleigh-vault',
  title: FAILED_TITLE,
  role: 'worker',
  driver: 'codex',
  status: 'failed',
  createdMinutes: FIXTURE_NOW_MINUTES - 49,
  released: true,
  summary: { parentSessionId: ORCHESTRATOR_SESSION_ID, branch: 'ao/sleigh-vault/root' },
  history: [
    {
      type: 'session.failed',
      at: 9,
      payload: {
        reason: 'protocol_error',
        message:
          "The worker's runner refused its first prompt: it does not accept orchestrator prompts.",
      },
    },
  ],
});

/** Every session these fixtures serve. */
export const orchestratorSessions: readonly OrchestratorSessionFixture[] = [
  orchestratorSession,
  startedOrchestratorSession,
  messagedWorkerSession,
  failedWorkerSession,
];

/**
 * The summary of a fixture session (what the home and lists return).
 *
 * @param fixture - The session.
 * @returns Its summary.
 */
function summaryOf(fixture: OrchestratorSessionFixture): SessionSummary {
  const { sandbox: _sandbox, ...summary } = fixture.detail;
  return summary;
}

/**
 * The cctf-2 orchestrator home (`GET`/`POST /api/projects/:id/orchestrator`).
 *
 * @param session - The orchestrator session, or null for none.
 * @returns The home, parsed.
 */
function homeWith(session: OrchestratorSessionFixture | null): OrchestratorHome {
  return OrchestratorHomeSchema.parse({
    projectId: project.id,
    session: session === null ? null : summaryOf(session),
    suggestions: DEFAULT_ORCHESTRATOR_SUGGESTIONS,
  });
}

/** No orchestrator session yet: the home (V2OrchestratorHome.html). */
export const emptyHome: OrchestratorHome = homeWith(null);

/** The working orchestrator: its chat (V2OrchestratorChat.html). */
export const activeHome: OrchestratorHome = homeWith(orchestratorSession);

/** What the home's first prompt created. */
export const startedHome: OrchestratorHome = homeWith(startedOrchestratorSession);
