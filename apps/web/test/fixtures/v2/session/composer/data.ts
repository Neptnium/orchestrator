import {
  AttachmentRefSchema,
  SessionDetailSchema,
  foldSessionActivity,
  parseSessionEvent,
  sessionSlug,
  workerBranchName,
  type AgentDriverId,
  type AgentEffort,
  type AgentOptions,
  type ApprovalMode,
  type AttachmentRef,
  type SessionDetail,
  type SessionEvent,
  type SessionStatus,
} from '@app/protocol';
import { FIXTURE_NOW_MINUTES, fixtureId, fixtureTime } from '../../shared/ids.ts';
import { project } from '../../shared/project.ts';
import { account } from '../../auth/account.ts';

/*
 * Sessions drawn by the composer's screenshots and tests (V2Composer.html):
 * not rows of SPEC.md's table, so they are served by the mock API but not
 * listed in the sidebar or on the board. Their events carry the composer's
 * contracts: settings in `session.created` and `session.configured`, the
 * models the driver reported (`agent.models`), an automatic permission
 * decision (`permission.resolved` with source `approval_mode`) and prompts
 * still queued behind a running turn, one with an attached file.
 */

/** A composer fixture session: what the API returns for it. */
export interface ComposerSessionFixture {
  /** Short name used by tests and shots. */
  slug: string;
  /** What `GET /api/sessions/:id` returns. */
  detail: SessionDetail;
  /** Its history, as the stream returns it. */
  events: readonly SessionEvent[];
}

/** File attached to the second queued prompt of `composer-queued`. */
export const queuedAttachment: AttachmentRef = AttachmentRefSchema.parse({
  id: fixtureId(6, 1),
  name: 'piste-traineau.gpx',
  mediaType: 'application/gpx+xml',
  size: 48_213,
  sha256: 'a3f1c2d4e5b6978877665544332211009988776655443322110099aabbccddee',
});

/** What the Claude Code driver of `composer-queued` reported (SPEC.md's sample names). */
const REPORTED_CLAUDE_MODELS = [
  {
    id: 'fable-5.2',
    label: 'Fable 5.2',
    supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
    supportedOptions: {
      fastMode: false,
      ultracode: true,
      autoCompactWindows: ['200k', '500k', '1m'],
    },
  },
  {
    id: 'opus-5.5',
    label: 'Opus 5.5',
    isDefault: true,
    supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
    supportedOptions: {
      fastMode: true,
      ultracode: true,
      autoCompactWindows: ['200k', '500k', '1m'],
    },
  },
  {
    id: 'opus-5.5-1m',
    label: 'Opus 5.5 (1M context)',
    supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
    supportedOptions: { fastMode: false, ultracode: false, autoCompactWindows: [] },
  },
  {
    id: 'sonnet-5.5',
    label: 'Sonnet 5.5',
    supportedEfforts: ['low', 'medium', 'high'],
    supportedOptions: { fastMode: false, ultracode: false, autoCompactWindows: [] },
  },
];

/** Settings a fixture session is created with, then configured to. */
interface SettingsInput {
  model: string | null;
  effort: AgentEffort | null;
  approvalMode: ApprovalMode;
  /** Agent options that are on; absent: none. */
  agentOptions?: AgentOptions;
}

/** What {@link composerSession} builds a session from. */
interface ComposerInput {
  slug: string;
  index: number;
  title: string;
  branch: string;
  driver: AgentDriverId;
  status: SessionStatus;
  created: SettingsInput;
  configured: SettingsInput | null;
  idleMinutes: number;
  supportsPromptQueueManagement?: boolean;
  /** Events after `session.ready` (and the configuration), seq and time assigned here. */
  history: { type: string; payload: unknown }[];
}

/**
 * Builds a composer fixture session (events parsed, status folded and checked).
 *
 * @param input - The session.
 * @returns The fixture.
 * @throws Error when the events do not fold to the expected status.
 */
function composerSession(input: ComposerInput): ComposerSessionFixture {
  const id = fixtureId(2, input.index);
  const sandboxId = fixtureId(3, input.index);
  const createdAt = fixtureTime(FIXTURE_NOW_MINUTES - 30);
  const updatedAt = fixtureTime(FIXTURE_NOW_MINUTES - input.idleMinutes);
  const bodies: { type: string; payload: unknown }[] = [
    {
      type: 'session.created',
      payload: {
        name: input.branch,
        repoUrl: project.repoUrl,
        driver: input.driver,
        sandboxId,
        ...input.created,
      },
    },
    { type: 'workspace.cloning', payload: { repoUrl: project.repoUrl } },
    {
      type: 'workspace.ready',
      payload: { path: project.path, repoUrl: project.repoUrl, commit: '4f1c2ab' },
    },
    {
      type: 'session.ready',
      payload: { workdir: project.path, driver: input.driver, runnerVersion: '0.1.0' },
    },
    ...(input.configured === null
      ? []
      : [
          {
            type: 'session.configured',
            payload: { commandId: fixtureId(4, input.index * 10), ...input.configured },
          },
        ]),
    ...input.history,
  ];
  const events = bodies.map((body, index) =>
    parseSessionEvent({
      seq: index + 1,
      ts: fixtureTime(FIXTURE_NOW_MINUTES - 30 + index),
      type: body.type,
      payload: body.payload,
    }),
  );
  const { status, activity } = foldSessionActivity(events);
  if (status !== input.status) {
    throw new Error(`Composer fixture ${input.slug}: events fold to ${status}`);
  }
  const settings = input.configured ?? input.created;
  const detail = SessionDetailSchema.parse({
    id,
    name: input.branch,
    status,
    driver: input.driver,
    repoUrl: project.repoUrl,
    sandboxId,
    lastSeq: events.length,
    supportsPromptQueueManagement: input.supportsPromptQueueManagement,
    createdAt,
    updatedAt,
    projectId: project.id,
    title: input.title,
    branch: workerBranchName(project.branchPrefix, sessionSlug(input.branch)),
    ...settings,
    activity,
    lastActivityAt: updatedAt,
    sandbox: {
      id: sandboxId,
      status: 'running',
      provider: 'docker',
      providerRef: `orch-sbx-${input.slug}`,
      runnerConnected: true,
      statusReason: null,
      createdAt,
      updatedAt,
    },
  });
  return { slug: input.slug, detail, events };
}

/** Base scenarios for the composer fixtures. */
const [queuedSession, idleSession] = [
  {
    slug: 'composer-queued',
    index: 201,
    title: 'OSINT easy : carte des pistes du traîneau (sleigh-map)',
    branch: 'sleigh-map',
    driver: 'claude-code',
    status: 'running',
    created: { model: 'opus-5.5', effort: 'high', approvalMode: 'approve_for_me' },
    configured: {
      model: 'opus-5.5',
      effort: 'xhigh',
      approvalMode: 'auto',
      agentOptions: { fastMode: true, autoCompactWindow: '500k' },
    },
    idleMinutes: 0,
    history: [
      {
        type: 'agent.models',
        payload: {
          driver: 'claude-code',
          models: REPORTED_CLAUDE_MODELS,
          currentModelId: 'opus-5.5',
        },
      },
      {
        type: 'user.message',
        payload: {
          commandId: fixtureId(4, 2011),
          text: 'Ajoute un sixième challenge OSINT : la carte des pistes du traîneau, niveau facile.',
        },
      },
      { type: 'turn.started', payload: { turnId: 'turn-1', commandId: fixtureId(4, 2011) } },
      {
        type: 'assistant.delta',
        payload: {
          turnId: 'turn-1',
          messageId: 'msg-1',
          text: "Je crée le dossier du challenge et j'écris l'énoncé.",
        },
      },
      {
        type: 'tool.call',
        payload: {
          turnId: 'turn-1',
          toolCallId: 'call-1',
          name: 'Write',
          title: 'Write challenges/sleigh-map/README.md',
          kind: 'edit',
          input: { path: 'challenges/sleigh-map/README.md' },
        },
      },
      // Auto mode allows edits: requested and resolved at once by the approval mode.
      {
        type: 'permission.requested',
        payload: {
          turnId: 'turn-1',
          requestId: 'perm-1',
          toolCallId: 'call-1',
          title: 'Écrire challenges/sleigh-map/README.md',
          description: null,
          options: [
            { optionId: 'allow', label: 'Autoriser', kind: 'allow_once' },
            { optionId: 'deny', label: 'Refuser', kind: 'reject_once' },
          ],
        },
      },
      {
        type: 'permission.resolved',
        payload: {
          turnId: 'turn-1',
          requestId: 'perm-1',
          decision: 'allow',
          optionId: 'allow',
          source: 'approval_mode',
        },
      },
      {
        type: 'tool.result',
        payload: { turnId: 'turn-1', toolCallId: 'call-1', status: 'completed', output: '' },
      },
      {
        type: 'user.message',
        payload: {
          commandId: fixtureId(4, 2012),
          text: 'Ajoute aussi un indice sur la latitude dans le README.',
        },
      },
      {
        type: 'user.message',
        payload: {
          commandId: fixtureId(4, 2013),
          text: 'Puis vérifie la trace GPX jointe avec le checker, relance les tests et pousse la branche sur la PR du challenge pour que la relecture puisse commencer.',
          attachments: [queuedAttachment],
        },
      },
    ],
  },
  // Idle on Codex (GPT-6.2-Sol, Low, Auto), as "Codex selected" in V2Composer.html.
  {
    slug: 'composer-codex',
    index: 202,
    title: 'OSINT multi : horaires du traîneau (sleigh-schedule)',
    branch: 'sleigh-schedule',
    driver: 'codex',
    status: 'ready',
    created: { model: 'gpt-6.2-sol', effort: 'low', approvalMode: 'auto' },
    configured: null,
    idleMinutes: 3,
    history: [],
  },
] satisfies [ComposerInput, ComposerInput];

/** The composer fixture sessions. */
export const composerSessions: readonly ComposerSessionFixture[] = [
  composerSession(queuedSession),
  composerSession({
    ...queuedSession,
    slug: 'composer-manage-queue',
    index: 203,
    supportsPromptQueueManagement: true,
    history: queuedSession.history.map((body) => {
      if (body.type !== 'user.message') return body;
      const payload = body.payload as { commandId: string; text: string };
      return {
        ...body,
        payload: {
          ...payload,
          authorId: payload.commandId === fixtureId(4, 2012) ? fixtureId(1, 2) : account.id,
        },
      };
    }),
  }),
  composerSession(idleSession),
];

/**
 * Finds a composer fixture session by slug.
 *
 * @param slug - `composer-queued` or `composer-codex`.
 * @returns The fixture.
 * @throws Error for an unknown slug.
 */
export function composerSessionBySlug(slug: string): ComposerSessionFixture {
  const found = composerSessions.find((candidate) => candidate.slug === slug);
  if (found === undefined) throw new Error(`No composer fixture "${slug}"`);
  return found;
}
