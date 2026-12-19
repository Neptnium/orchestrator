import { fixtureId } from '../../shared/ids.ts';

/*
 * Rich-timeline histories (docs/protocol.md, "Rich timeline") of two SPEC
 * workers, for the chat blocks of V2Conversation.html and
 * V2MobileSession.html. `sessions.ts` appends them after the session's
 * opening events; they go through the protocol schemas there.
 *
 * - santa-badge (working): a finished turn (folded under "Worked for", its
 *   plan done, the files it changed), then a running turn with a plan at
 *   2/5, a group of four calls (one long output), a running command, a
 *   background task in the strip.
 * - christmas-bauble (idle): one finished turn whose steps are the mockup's
 *   ("Listed sessions", "Wrote r5.md", "Ran sp"), its last message and its
 *   files changed card.
 * - speed-trap (idle): a turn the user cancelled while its plan had a step in
 *   progress and a command waited for permission (the browser smoke test's
 *   cancel probe): its plan stays at 1/3 with that step not finished.
 */

/** An event to append: type, payload, and seconds after the session's creation. */
export interface FixtureBody {
  type: string;
  payload: unknown;
  after: number;
}

/** Folder of the santa-badge challenge in the cctf-2 repository. */
const BADGE = 'iot_hard_santa-badge_cpa';

/** Folder of the christmas-bauble challenge. */
const BAUBLE = 'forensics_medium_christmas-bauble_qr';

/** Folder of the speed-trap challenge. */
const TRAP = 'osint_multi_speed-trap_qr';

/** Status of a plan step. */
type StepStatus = 'pending' | 'in_progress' | 'completed';

/**
 * A plan step.
 *
 * @param content - What the step does.
 * @param status - Its status.
 * @returns The step.
 */
function step(content: string, status: StepStatus) {
  return { content, status, priority: null };
}

/**
 * Output of the trace shrinking script: long enough to be cut in the block.
 *
 * @returns 30 lines.
 */
function shrinkOutput(): string {
  const lines = ['loading traces.npz (5000 × 6200 float64, 248.0 MiB)'];
  for (let chunk = 1; chunk <= 25; chunk += 1) {
    lines.push(
      `chunk ${String(chunk).padStart(2, '0')}/25: 200 traces → float16, max error 3.1e-4`,
    );
  }
  lines.push('wrote traces.npz (5000 × 6200 float16, 41.2 MiB)');
  lines.push('sha256 7c1f…9e42');
  lines.push('ratio 6.02×');
  lines.push('done in 27.8 s');
  return lines.join('\n');
}

/**
 * The working session: a finished turn, then one in progress.
 *
 * @param index - The session's index, for distinct command ids.
 * @returns The events, in order.
 */
function santaBadge(index: number): FixtureBody[] {
  const t1 = 'turn-1';
  const t2 = 'turn-2';
  const exec = (turnId: string, toolCallId: string, command: string, description?: string) => ({
    turnId,
    toolCallId,
    name: 'Bash',
    title: command,
    kind: 'execute',
    input: { command },
    command,
    ...(description === undefined ? {} : { description }),
  });
  const result = (turnId: string, toolCallId: string, output: string, exitCode = 0) => ({
    turnId,
    toolCallId,
    status: exitCode === 0 ? 'completed' : 'failed',
    output,
    exitCode,
  });
  return [
    {
      type: 'user.message',
      after: 1500,
      payload: {
        commandId: fixtureId(4, index),
        text: "Prépare les traces de consommation du badge et vérifie que l'attaque CPA retrouve la clé.",
      },
    },
    { type: 'turn.started', after: 1501, payload: { turnId: t1 } },
    {
      type: 'plan.updated',
      after: 1504,
      payload: {
        turnId: t1,
        planId: 'plan',
        entries: [
          step('Capturer 5000 traces avec le simulateur', 'in_progress'),
          step("Écrire l'attaque CPA de référence", 'pending'),
          step('Documenter la méthode dans WRITEUP.md', 'pending'),
        ],
        explanation: null,
      },
    },
    {
      type: 'assistant.delta',
      after: 1506,
      payload: {
        turnId: t1,
        messageId: 'msg-1',
        text: "Je capture les traces avec le simulateur, puis j'écris l'attaque de référence.",
      },
    },
    {
      type: 'tool.call',
      after: 1510,
      payload: exec(t1, 'call-1', 'python3 sim/capture.py --traces 5000 --out traces.npz'),
    },
    {
      type: 'tool.result',
      after: 1548,
      payload: result(t1, 'call-1', '5000/5000 traces captured (248.0 MiB)\nwrote traces.npz\n'),
    },
    {
      type: 'tool.call',
      after: 1552,
      payload: {
        turnId: t1,
        toolCallId: 'call-2',
        name: 'Write',
        title: `Write ${BADGE}/solve/cpa.py`,
        kind: 'edit',
        input: { file_path: `${BADGE}/solve/cpa.py`, content: 'import numpy as np\n' },
        paths: [{ path: `${BADGE}/solve/cpa.py`, line: null }],
      },
    },
    {
      type: 'tool.result',
      after: 1553,
      payload: {
        turnId: t1,
        toolCallId: 'call-2',
        status: 'completed',
        output: '',
        files: [{ path: `${BADGE}/solve/cpa.py`, added: 84, removed: 0 }],
      },
    },
    {
      type: 'tool.call',
      after: 1560,
      payload: exec(t1, 'call-3', 'python3 solve/cpa.py traces.npz', 'Run the CPA attack'),
    },
    {
      type: 'tool.result',
      after: 1602,
      payload: result(
        t1,
        'call-3',
        'key byte 0..15 recovered after 3200 traces\nkey: 2b7e1516…4f3c\n',
      ),
    },
    {
      type: 'plan.updated',
      after: 1610,
      payload: {
        turnId: t1,
        planId: 'plan',
        entries: [
          step('Capturer 5000 traces avec le simulateur', 'completed'),
          step("Écrire l'attaque CPA de référence", 'completed'),
          step('Documenter la méthode dans WRITEUP.md', 'completed'),
        ],
        explanation: null,
      },
    },
    {
      type: 'assistant.delta',
      after: 1620,
      payload: {
        turnId: t1,
        messageId: 'msg-2',
        text: `L'attaque CPA retrouve la clé AES complète avec 3 200 traces. Le solveur est dans \`${BADGE}/solve/cpa.py\` et la méthode est décrite dans \`WRITEUP.md\`.`,
      },
    },
    {
      type: 'files.changed',
      after: 1623,
      payload: {
        turnId: t1,
        files: [
          {
            path: `${BADGE}/solve/cpa.py`,
            change: 'added',
            previousPath: null,
            added: 84,
            removed: 0,
          },
          {
            path: `${BADGE}/WRITEUP.md`,
            change: 'modified',
            previousPath: null,
            added: 22,
            removed: 1,
          },
          {
            path: `${BADGE}/challenge.toml`,
            change: 'modified',
            previousPath: null,
            added: 3,
            removed: 0,
          },
        ],
        totalFiles: 3,
        linesAdded: 109,
        linesRemoved: 1,
      },
    },
    {
      type: 'turn.completed',
      after: 1625,
      payload: {
        turnId: t1,
        stopReason: 'end_turn',
        usage: { inputTokens: 41_380, outputTokens: 3_912 },
      },
    },
    {
      type: 'user.message',
      after: 5280,
      payload: {
        commandId: fixtureId(4, 200 + index),
        text: 'Réduis les traces pour que le challenge tienne sous 64 Mio, puis relance le solveur.',
      },
    },
    { type: 'turn.started', after: 5281, payload: { turnId: t2 } },
    {
      type: 'plan.updated',
      after: 5285,
      payload: {
        turnId: t2,
        planId: 'plan',
        entries: [
          step('Compresser les traces en float16', 'completed'),
          step('Mettre à jour challenge.toml', 'completed'),
          step('Vérifier que la CPA passe encore', 'in_progress'),
          step('Pousser la branche santa-badge-cpa', 'pending'),
          step("Envoyer le rapport à l'orchestrateur", 'pending'),
        ],
        explanation: null,
      },
    },
    {
      type: 'assistant.delta',
      after: 5290,
      payload: {
        turnId: t2,
        messageId: 'msg-1',
        text: `Je compresse les traces en \`float16\` dans \`${BADGE}/traces.npz\` : elles passent de 248 Mio à 41 Mio, et je mets à jour \`challenge.toml\`.`,
      },
    },
    {
      type: 'tool.call',
      after: 5300,
      payload: exec(t2, 'call-4', 'python3 tools/shrink.py traces.npz --dtype float16'),
    },
    { type: 'tool.result', after: 5328, payload: result(t2, 'call-4', shrinkOutput()) },
    {
      type: 'tool.call',
      after: 5332,
      payload: {
        turnId: t2,
        toolCallId: 'call-5',
        name: 'Read',
        title: `Read ${BADGE}/challenge.toml`,
        kind: 'read',
        input: { file_path: `${BADGE}/challenge.toml` },
        paths: [{ path: `${BADGE}/challenge.toml`, line: null }],
      },
    },
    {
      type: 'tool.result',
      after: 5333,
      payload: {
        turnId: t2,
        toolCallId: 'call-5',
        status: 'completed',
        output: '[challenge]\nname = "santa-badge"\nmemory = "128Mi"\n',
      },
    },
    {
      type: 'tool.call',
      after: 5340,
      payload: {
        turnId: t2,
        toolCallId: 'call-6',
        name: 'Edit',
        title: 'Preparing file…',
        kind: 'edit',
        input: {},
        paths: [{ path: `${BADGE}/challenge.toml`, line: 3 }],
      },
    },
    {
      type: 'tool.updated',
      after: 5341,
      payload: {
        turnId: t2,
        toolCallId: 'call-6',
        title: `Edit ${BADGE}/challenge.toml`,
        input: {
          file_path: `${BADGE}/challenge.toml`,
          old_string: 'memory = "128Mi"',
          new_string: 'memory = "64Mi"',
        },
      },
    },
    {
      type: 'tool.result',
      after: 5342,
      payload: {
        turnId: t2,
        toolCallId: 'call-6',
        status: 'completed',
        output: '',
        files: [{ path: `${BADGE}/challenge.toml`, added: 1, removed: 1 }],
      },
    },
    {
      type: 'tool.call',
      after: 5398,
      payload: exec(
        t2,
        'call-7',
        'python3 sim/server.py --port 1337 &',
        'Start the badge simulator',
      ),
    },
    {
      type: 'task.started',
      after: 5400,
      payload: {
        taskId: 'bg-1',
        turnId: t2,
        toolCallId: 'call-7',
        kind: 'shell',
        title: 'Badge simulator on port 1337',
        command: 'python3 sim/server.py --port 1337',
        canStop: true,
      },
    },
    {
      type: 'tool.result',
      after: 5401,
      payload: result(t2, 'call-7', 'started in the background (bg-1)'),
    },
    {
      type: 'task.updated',
      after: 5410,
      payload: { taskId: 'bg-1', summary: '3 clients connectés' },
    },
    {
      type: 'assistant.delta',
      after: 5880,
      payload: {
        turnId: t2,
        messageId: 'msg-2',
        text: 'Le simulateur tourne. Je relance le solveur sur les traces compressées pour vérifier que la clé sort toujours.',
      },
    },
    {
      type: 'tool.call',
      after: 5900,
      payload: exec(t2, 'call-8', 'python3 solve/cpa.py traces.npz --traces 3200'),
    },
  ];
}

/**
 * The idle session: one finished turn with the mockup's steps.
 *
 * @param index - The session's index, for distinct command ids.
 * @returns The events, in order.
 */
function christmasBauble(index: number): FixtureBody[] {
  const turnId = 'turn-1';
  const listing = [
    'cctf-2:',
    '  SESSION  BRANCH                   STATE   AGE',
    '  ao-2     -                        idle    1d',
    '  ao-3     ao/challenge-ideas/root  active  8m',
    '  ao-4     ao/uart-capture/root     active  8m',
    '  ao-5     ao/iot-mqtt-chal/root    active  8m',
    '1 orchestrator session hidden (--all to show).',
  ].join('\n');
  const brief = [
    "# Challenge à construire : le footing de l'elfe (`osint_easy_elf-run_qr`, 1 flag)",
    '',
    'Un elfe a publié la trace GPX de son footing du matin. Le départ',
    'est masqué, mais le parcours passe devant trois repères publics.',
    '',
    "**Flag, le point de départ (easy) :** retrouver la rue d'où part",
    'la trace, à partir des repères et du dénivelé.',
    '',
    '**Points de vigilance :**',
    '- **Trace fictive.** Aucun vrai domicile : départ dans un lieu public.',
    '- **Carte sous licence libre**, créditée dans le README.',
  ].join('\n');
  return [
    {
      type: 'user.message',
      after: 1799,
      payload: {
        commandId: fixtureId(4, index),
        text: "Vérifie les sessions en cours et écris le brief r5 pour le footing de l'elfe.",
      },
    },
    { type: 'turn.started', after: 1800, payload: { turnId } },
    {
      type: 'assistant.delta',
      after: 1804,
      payload: {
        turnId,
        messageId: 'msg-1',
        text: "Je regarde d'abord quelles sessions tournent, puis j'écris le brief.",
      },
    },
    {
      type: 'tool.call',
      after: 1806,
      payload: {
        turnId,
        toolCallId: 'call-1',
        name: 'Bash',
        title: 'ao session ls',
        kind: 'execute',
        input: { command: 'ao session ls --project cctf-2 2>&1 | head -12' },
        command: 'ao session ls --project cctf-2 2>&1 | head -12',
        description: 'Listed sessions',
      },
    },
    {
      type: 'tool.result',
      after: 1808,
      payload: { turnId, toolCallId: 'call-1', status: 'completed', output: listing, exitCode: 0 },
    },
    {
      type: 'tool.call',
      after: 1820,
      payload: {
        turnId,
        toolCallId: 'call-2',
        name: 'Write',
        title: 'Write /tmp/cctf-iot.zEx8/r5.md',
        kind: 'edit',
        input: { file_path: '/tmp/cctf-iot.zEx8/r5.md', content: brief },
        paths: [{ path: '/tmp/cctf-iot.zEx8/r5.md', line: null }],
      },
    },
    {
      type: 'tool.result',
      after: 1821,
      payload: {
        turnId,
        toolCallId: 'call-2',
        status: 'completed',
        output: '',
        files: [{ path: '/tmp/cctf-iot.zEx8/r5.md', added: 11, removed: 0 }],
      },
    },
    {
      type: 'assistant.delta',
      after: 1824,
      payload: {
        turnId,
        messageId: 'msg-2',
        text: 'Le brief est prêt. Je lance les vérifications du dépôt.',
      },
    },
    {
      type: 'tool.call',
      after: 1826,
      payload: {
        turnId,
        toolCallId: 'call-3',
        name: 'Bash',
        title: 'sp',
        kind: 'execute',
        input: { command: 'sp' },
        command: 'sp',
      },
    },
    {
      type: 'tool.result',
      after: 1846,
      payload: {
        turnId,
        toolCallId: 'call-3',
        status: 'completed',
        output: 'checks: 14 passed, 0 failed\n',
        exitCode: 0,
      },
    },
    {
      type: 'assistant.delta',
      after: 1849,
      payload: {
        turnId,
        messageId: 'msg-3',
        text: `Le correctif est poussé sur la PR #94 : le reflet donne bien la rue de départ. \`${BAUBLE}/challenge.toml\` a maintenant \`[challenge.limits]\` avec \`submissions = 3\`, et \`python3 tools/gzctf.py check\` passe.\n\nLe proxy applique la même limite :\n\n\`\`\`lua\n-- 3 soumissions par équipe et par challenge\nlocal limit = 3\nlocal key = ngx.var.team .. ":" .. ngx.var.challenge\nif (ngx.shared.submissions:incr(key, 1, 0)) > limit then\n  return ngx.exit(429)\nend\n\`\`\``,
      },
    },
    {
      type: 'files.changed',
      after: 1851,
      payload: {
        turnId,
        files: [
          {
            path: `${BAUBLE}/challenge.toml`,
            change: 'modified',
            previousPath: null,
            added: 3,
            removed: 0,
          },
          {
            path: `${BAUBLE}/README.2.md`,
            change: 'modified',
            previousPath: null,
            added: 1,
            removed: 1,
          },
          {
            path: `${BAUBLE}/WRITEUP.md`,
            change: 'modified',
            previousPath: null,
            added: 2,
            removed: 1,
          },
        ],
        totalFiles: 3,
        linesAdded: 6,
        linesRemoved: 2,
      },
    },
    {
      type: 'turn.completed',
      after: 1852,
      payload: {
        turnId,
        stopReason: 'end_turn',
        usage: { inputTokens: 18_420, outputTokens: 1_310 },
      },
    },
  ];
}

/**
 * The idle session whose last turn the user cancelled: the plan's second step
 * was in progress and a command waited for permission. Ends four minutes
 * before the samples' "now", as the worker's idle time says.
 *
 * @param index - The session's index, for distinct command ids.
 * @returns The events, in order.
 */
function speedTrap(index: number): FixtureBody[] {
  const turnId = 'turn-1';
  const plan = (blur: StepStatus, check: StepStatus) => ({
    turnId,
    planId: 'plan',
    entries: [
      step('Flouter la plaque sur radar.jpg', blur),
      step('Relancer les vérifications du challenge', check),
      step('Pousser la correction sur la PR #95', 'pending'),
    ],
    explanation: null,
  });
  const check = `python3 tools/gzctf.py check ${TRAP}`;
  return [
    {
      type: 'user.message',
      after: 5940,
      payload: {
        commandId: fixtureId(4, index),
        text: 'Floute davantage la plaque sur radar.jpg, puis relance les vérifications du challenge.',
      },
    },
    { type: 'turn.started', after: 5941, payload: { turnId } },
    { type: 'plan.updated', after: 5944, payload: plan('in_progress', 'pending') },
    {
      type: 'assistant.delta',
      after: 5946,
      payload: {
        turnId,
        messageId: 'msg-1',
        text: `Je renforce le flou de la plaque dans \`${TRAP}/radar.jpg\`, puis je relance les vérifications.`,
      },
    },
    {
      type: 'tool.call',
      after: 5950,
      payload: {
        turnId,
        toolCallId: 'call-1',
        name: 'Bash',
        title: 'python3 tools/blur.py',
        kind: 'execute',
        input: { command: `python3 tools/blur.py ${TRAP}/radar.jpg --region plate --sigma 12` },
        command: `python3 tools/blur.py ${TRAP}/radar.jpg --region plate --sigma 12`,
        description: 'Blur the plate',
      },
    },
    {
      type: 'tool.result',
      after: 5962,
      payload: {
        turnId,
        toolCallId: 'call-1',
        status: 'completed',
        output: 'blurred region plate (412×96 px), sigma 12\nwrote radar.jpg\n',
        exitCode: 0,
      },
    },
    { type: 'plan.updated', after: 5965, payload: plan('completed', 'in_progress') },
    {
      type: 'assistant.delta',
      after: 5968,
      payload: {
        turnId,
        messageId: 'msg-2',
        text: "La plaque n'est plus lisible. Je relance les vérifications pour confirmer que le flag reste trouvable à partir du radar.",
      },
    },
    {
      type: 'tool.call',
      after: 5972,
      payload: {
        turnId,
        toolCallId: 'call-2',
        name: 'Bash',
        title: check,
        kind: 'execute',
        input: { command: check },
        command: check,
      },
    },
    {
      type: 'permission.requested',
      after: 5973,
      payload: {
        turnId,
        requestId: 'perm-1',
        toolCallId: 'call-2',
        title: 'Lancer les vérifications du challenge',
        description: check,
        options: [
          { optionId: 'allow', label: 'Autoriser', kind: 'allow_once' },
          { optionId: 'deny', label: 'Refuser', kind: 'reject_once' },
        ],
      },
    },
    {
      type: 'permission.resolved',
      after: 6058,
      payload: {
        turnId,
        requestId: 'perm-1',
        decision: 'deny',
        optionId: null,
        source: 'cancelled',
      },
    },
    {
      type: 'files.changed',
      after: 6059,
      payload: {
        turnId,
        files: [
          {
            path: `${TRAP}/radar.jpg`,
            change: 'modified',
            previousPath: null,
            added: null,
            removed: null,
          },
        ],
        totalFiles: 1,
        linesAdded: 0,
        linesRemoved: 0,
      },
    },
    {
      type: 'turn.completed',
      after: 6060,
      payload: { turnId, stopReason: 'cancelled', usage: null },
    },
  ];
}

/** Rich histories by worker slug, appended after the session's opening events. */
export const RICH_HISTORIES: Readonly<Record<string, (index: number) => FixtureBody[]>> = {
  'santa-badge': santaBadge,
  'christmas-bauble': christmasBauble,
  'speed-trap': speedTrap,
};
