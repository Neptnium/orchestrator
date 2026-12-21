import { z } from 'zod';
import {
  AGENT_HOST_CAPABILITY,
  AgentExecutionModeSchema,
  HostedHostFrameSchema,
  HostedHostReplySchema,
  HostedSandboxFrameSchema,
  HostedSandboxReplySchema,
} from './agent-host.js';
import {
  PreviewAbortMessageSchema,
  PreviewAckMessageSchema,
  PreviewDataMessageSchema,
  PreviewEndMessageSchema,
  PreviewHeadersMessageSchema,
  PreviewOpenMessageSchema,
  PreviewPortsMessageSchema,
  PreviewReadyMessageSchema,
} from './preview.js';
import { SANDBOX_SLEEP_CAPABILITY, SandboxSleepCommandSchema } from './sandbox-idle.js';
import { OrchestratorRestartContextSchema } from './orchestrator-lifecycle.js';
import { AgentInstructionsMarkdownSchema } from './organizations.js';
import {
  AgentEffortSchema,
  AgentOptionsPatchSchema,
  AgentOptionsSchema,
  ApprovalModeSchema,
  ModelIdSchema,
} from './agent.js';
import { AttachmentListSchema } from './attachments.js';
import { PromptSourceSchema } from './automation.js';
import { BrowserRequestMessageSchema, BrowserResponseMessageSchema } from './browser.js';
import {
  AgentDriverIdSchema,
  IdSchema,
  LocalIdSchema,
  MAX_PROMPT_LENGTH,
  PROTOCOL_VERSION,
  SeqSchema,
} from './common.js';
import { SessionEventSchema } from './events.js';
import { PromptQueueOrderSchema } from './prompt-queue.js';
import { EventChunkMessageSchema } from './frames.js';
import { GitRefNameSchema, GitRefTextSchema } from './git.js';
import {
  OrchestratorRequestMessageSchema,
  OrchestratorResponseMessageSchema,
} from './orchestrator.js';
import { GitBranchNameSchema, ProjectRepositorySchema } from './projects.js';
import {
  MAX_PULL_REQUEST_ERROR_MESSAGE_LENGTH,
  MAX_PULL_REQUEST_TITLE_LENGTH,
  PullRequestErrorCodeSchema,
  PullRequestLinkOriginSchema,
} from './pull-requests.js';
import {
  CUE_SCRIPT_TIME_LIMIT_MINUTES,
  MAX_SCRIPT_COMMAND_LENGTH,
  MAX_SCRIPT_TITLE_LENGTH,
  RunnerScriptsSchema,
} from './scripts.js';
import {
  RecoveryAttachSchema,
  RecoveryBranchStateSchema,
  RecoveryWorkspacesSchema,
  SESSION_RECOVERY_CAPABILITY,
} from './recovery.js';
import { SHARED_SANDBOX_CAPABILITY } from './shared-sandboxes.js';
import { HandoffEventPayloadSchema, SessionTransferredPayloadSchema } from './session-handoff.js';
import { SessionRoleSchema } from './session-meta.js';
import { WorkspaceRequestMessageSchema, WorkspaceResponseMessageSchema } from './workspace.js';
import { WorkerUpdateMessageSchema } from './worker-reports.js';
import { RunnerResourceUsageMessageSchema } from './sandbox-admin.js';

/*
 * Runner ↔ server WebSocket messages and runner commands.
 * Every message is one JSON text frame with a `type` discriminator. The one
 * exception is a browser frame, a binary frame (`encodeBrowserFrame`), which
 * a runner sends only after the server started a stream.
 *
 * Compatibility: commands are stored in `runner_commands` and resent, and the
 * runner and the server can run different versions. A field added to an
 * existing message is `.optional()` (absent means its documented default);
 * a new command kind is only sent to a runner that announced the matching
 * capability in `hello` (see {@link RUNNER_CAPABILITIES}).
 */

/**
 * Capability of a runner whose linked sessions clone their common checkout
 * when it is missing (after a reset); see {@link RUNNER_CAPABILITIES}.
 */
export const WORKSPACE_SEED_CAPABILITY = 'workspace.seed';

/**
 * Features a runner may announce in `hello.capabilities`.
 *
 * @remarks
 * The server sends a command kind, or a field, that an older runner would
 * not understand only to runners announcing its capability:
 * - `session.configure`: the `session.configure` command and the
 *   `session.configured` event; also the agent settings of `session.attach`.
 * - `session.cancel_prompt`: the `session.cancel_prompt` command and the
 *   `prompt.cancelled` event.
 * - `prompt.queue_management`: editing and reordering accepted prompts before they start.
 * - `prompt.attachments`: `attachments` on `session.prompt`; the runner
 *   downloads their bytes ({@link runnerAttachmentPath}) and checks them
 *   ({@link checkAttachmentDownload}) before the prompt's turn.
 * - `approval_modes`: the runner applies {@link decideApproval} with the
 *   session's approval mode.
 * - `agent_options`: the runner takes `agentOptions` (fast mode, Ultracode,
 *   auto-compact window) on `session.attach` and `session.configure`.
 * - `agent.models`: the runner emits `agent.models`.
 * - `plan.updated`: the runner emits `plan.updated`.
 * - `tool.updated`: the runner emits `tool.updated` and fills the detail
 *   fields of `tool.call` and `tool.result` (`command`, `description`,
 *   `paths`, `exitCode`, `files`) when its driver knows them.
 * - `tasks`: the runner emits `task.started`, `task.updated` and
 *   `task.ended`, and handles the `session.stop_task` command.
 * - `files.changed`: the runner emits `files.changed` at the end of turns.
 * - `usage.updated`: the runner emits `usage.updated` when its driver
 *   reports usage.
 * - `workspace.rpc`: the runner answers `workspace.request` messages.
 * - `git.credentials`: the runner gets git's credentials from the server
 *   ({@link runnerGitCredentialPath}) for clone, fetch and push, registers
 *   each for redaction and stores none. The server attaches a session whose
 *   repository needs a credential only to such a runner.
 * - `git.branches`: the runner checks out the `branch` of `session.attach`
 *   (from `baseBranch`) and emits `branch.created` and `branch.pushed`.
 * - `pull_requests`: the runner emits `pull_request.requested` and handles
 *   the `session.link_pull_request` and `session.fail_pull_request`
 *   commands (`pull_request.linked`, `pull_request.failed`).
 * - `prompt.source`: the runner copies the `source` of `session.prompt`
 *   into `user.message`, and always writes `turn.started.commandId`.
 * - `reviews`: in a reviewer session, the runner emits `review.submitted`
 *   for a prompt whose source is `review_request`; implies `prompt.source`.
 * - `orchestrator.tools`: for a session attached with the `orchestrator`
 *   role, the runner gives the agent the orchestrator tools, sends
 *   `orchestrator.request` for each call and emits `worker.spawned`.
 * - `orchestrator.prompts`: the runner knows the prompt sources
 *   `orchestrator` and `worker_waiting` and copies them into
 *   `user.message`; implies `prompt.source`.
 * - `browser`: the runner has a browser for its sessions' agents: it emits
 *   `browser.opened`, `browser.navigated`, `browser.agent_browsing` and
 *   `browser.closed`, answers `browser.request`, and sends browser frames
 *   (binary) while a stream is started.
 * - `redaction.stream`: the runner redacts `assistant.delta` and
 *   `reasoning.delta` across chunks, tool events and synthetic message IDs
 *   within each turn ({@link SecretStream}). It announces this capability
 *   only if it can preserve each writer's text order and matching state
 *   for every driver it can attach on the connection. The server returns
 *   worker text to an orchestrator only under this guarantee.
 * - `scripts`: the runner runs the `scripts` of `session.attach` (Setup
 *   before the agent starts, Cleanup when detached), handles the
 *   `session.run_script` and `session.stop_script` commands, and emits
 *   `script.started` and `script.finished`.
 * - `project.mcp`: the runner requests project MCP declarations with the
 *   environment and gives them to the agent driver.
 * - `environment`: the runner gets the project's environment variables from
 *   the server (`runnerEnvironmentPath`) before the setup and the agent
 *   start, registers each value for redaction, hands them to the agent's
 *   processes and the scripts, and stores none.
 * - `artifacts`: the runner gives the agent a tool that saves a file as an
 *   artifact, uploads it (`runnerArtifactUploadPath`) and emits
 *   `artifact.created`.
 * - `automation.prompts`: the runner knows the prompt source `automation`
 *   and copies it into `user.message`; implies `prompt.source`.
 * - `command.receipts`: the runner keeps durable receipts until the server
 *   confirms settlement. Both sides support receipt reconciliation on reconnect.
 * - `model_gateway`: the runner applies the `modelGateway` part of an agent
 *   credential: it points the agent CLI at the server's model gateway with
 *   the gateway token (docs/protocol.md, "Model gateway"). The server sends
 *   a gateway credential to no other runner.
 * - `network.denied`: the runner handles the `session.network_denied`
 *   command and writes `network.denied`.
 * - `workspace.seed` ({@link WORKSPACE_SEED_CAPABILITY}): a linked
 *   (`sharedWorkspace`) session clones its common checkout when it is
 *   missing, so a shared sandbox can be reset to a clean image.
 *
 * Capabilities are plain strings on the wire, so a newer runner's unknown
 * ones are ignored, not refused.
 */
export const RUNNER_CAPABILITIES = [
  SANDBOX_SLEEP_CAPABILITY,
  SHARED_SANDBOX_CAPABILITY,
  'session.configure',
  'session.cancel_prompt',
  'prompt.queue_management',
  'prompt.attachments',
  'approval_modes',
  'agent_options',
  'agent.models',
  'plan.updated',
  'tool.updated',
  'tasks',
  'files.changed',
  'usage.updated',
  'workspace.rpc',
  'git.credentials',
  'git.branches',
  'pull_requests',
  'prompt.source',
  'reviews',
  'orchestrator.tools',
  'orchestrator.prompts',
  'worker.updates',
  'browser',
  'preview',
  'redaction.stream',
  'scripts',
  'environment',
  'project.mcp',
  'artifacts',
  'automation.prompts',
  'session.transfer',
  'session.handoff',
  'command.receipts',
  'agent_credential.fetch',
  'model_gateway',
  'network.denied',
  WORKSPACE_SEED_CAPABILITY,
  SESSION_RECOVERY_CAPABILITY,
  AGENT_HOST_CAPABILITY,
  'git.repositories',
] as const;

/** A capability a runner may announce, see {@link RUNNER_CAPABILITIES}. */
export type RunnerCapability = (typeof RUNNER_CAPABILITIES)[number];

/** Maximum command ids in a receipt reconciliation frame. */
export const MAX_COMMAND_RECEIPTS_PER_FRAME = 500;

const commandReceiptIds = z.array(IdSchema).min(1).max(MAX_COMMAND_RECEIPTS_PER_FRAME);

/** Fields shared by every runner command. */
const commandBase = {
  /** Unique id; the runner acks it and ignores it if seen again. */
  commandId: IdSchema,
  /** Session the command targets. */
  sessionId: IdSchema,
};

/** Validates the checkout list persisted by both the server and the runner. */
export const RunnerRepositorySnapshotSchema = z
  .array(ProjectRepositorySchema)
  .min(1)
  .refine(
    (repositories) =>
      repositories.filter(({ primary }) => primary).length === 1 &&
      new Set(repositories.map(({ id }) => id)).size === repositories.length &&
      new Set(repositories.map(({ folderName }) => folderName.toLowerCase())).size ===
        repositories.length,
    'Repository snapshots require one primary and unique repository ids and folders',
  );

/** Durable commands sent by the server to a runner, resent until acked by `commandId`. */
export const RunnerCommandSchema = z.discriminatedUnion('kind', [
  SandboxSleepCommandSchema,
  z.object({
    ...commandBase,
    kind: z.literal('session.attach'),
    /** Retains the handoff fence when rebuilding a lost runner buffer. */
    handoffPauseId: IdSchema.optional(),
    name: z.string(),
    driver: AgentDriverIdSchema,
    agentExecutionMode: AgentExecutionModeSchema.optional(),
    repoUrl: z.string().nullable(),
    /** Frozen project repositories. Absent for sessions with only a legacy URL. */
    repositories: RunnerRepositorySnapshotSchema.optional(),
    /** Prepare a linked worktree in the existing sandbox repository. */
    sharedWorkspace: z.literal(true).optional(),
    /** First seq the runner must use for this session (the server wrote the ones before). */
    nextSeq: SeqSchema,
    /** Earlier chat text for the first turn in a replacement orchestrator sandbox. */
    conversationContext: OrchestratorRestartContextSchema.optional(),
    /** Rebuild the buffer in a workspace that was already prepared. */
    recovery: RecoveryAttachSchema.optional(),
    /** Committed push baseline for the existing checkout, when available. */
    recoveryBranch: RecoveryBranchStateSchema.optional(),
    /** Model to start with; `null` or absent: the driver's default. */
    model: ModelIdSchema.nullable().optional(),
    /** Effort to start with; `null` or absent: the default. */
    effort: AgentEffortSchema.nullable().optional(),
    /** Approval mode to start with; absent: `DEFAULT_APPROVAL_MODE`. */
    approvalMode: ApprovalModeSchema.optional(),
    /**
     * Agent options to start with; absent: none. Sent only to runners
     * announcing `agent_options`.
     */
    agentOptions: AgentOptionsSchema.optional(),
    /**
     * The session's branch (`workerBranchName`), to create and check out
     * once the workspace is ready; absent: stay on the cloned branch. Acted
     * on by runners announcing `git.branches` (`branch.created`).
     */
    branch: GitBranchNameSchema.optional(),
    /** Branch to start `branch` from; absent: the repository's default branch. */
    baseBranch: GitRefNameSchema.optional(),
    /** A continuation must successfully check out its branch before becoming ready. */
    requireBranch: z.literal(true).optional(),
    /**
     * The session's role; absent: `worker`. A runner announcing
     * `orchestrator.tools` gives the agent of an `orchestrator` session the
     * orchestrator tools; an older runner ignores the field, and the session
     * is then a chat without them. It only says which tools to offer: the
     * server authorizes every request from its own rows.
     */
    role: SessionRoleSchema.optional(),
    /** Organization Markdown captured on first start. Absent for older sessions or empty rules. */
    agentInstructions: AgentInstructionsMarkdownSchema.optional(),
    /**
     * The project's "Agent merges" when not `off`: the agent's instructions
     * then mention the merge command. Only what to tell the agent: the
     * server decides each merge.
     */
    agentMerges: z.enum(['ask', 'auto']).optional(),
    /**
     * The project's enabled Setup and Cleanup steps when the session was
     * created; absent: none. Sent only to runners announcing `scripts`,
     * which run the setup once the workspace and the branch are ready and
     * before the agent starts, and the cleanup when detached.
     */
    scripts: RunnerScriptsSchema.optional(),
  }),
  z.object({
    ...commandBase,
    kind: z.literal('session.transfer'),
    ...SessionTransferredPayloadSchema.omit({ commandId: true }).shape,
    conversationContext: OrchestratorRestartContextSchema.optional(),
  }),
  z.object({
    ...commandBase,
    kind: z.literal('session.handoff'),
    transition: HandoffEventPayloadSchema.omit({ commandId: true }),
    selection: z
      .object({ driver: AgentDriverIdSchema, model: ModelIdSchema.nullable() })
      .optional(),
    conversationContext: OrchestratorRestartContextSchema.optional(),
  }),
  z.object({
    ...commandBase,
    kind: z.literal('session.prompt'),
    /** Account that sent the prompt, when it was sent on behalf of a user. */
    authorId: IdSchema.optional(),
    text: z.string().min(1).max(MAX_PROMPT_LENGTH),
    /** Files attached to the prompt, copied into `user.message`; absent: none. */
    attachments: AttachmentListSchema.optional(),
    /**
     * Where the prompt comes from when the user did not type it, copied
     * into `user.message`; absent: the user typed it. Sent only to runners
     * announcing `prompt.source`.
     */
    source: PromptSourceSchema.optional(),
  }),
  z.object({
    ...commandBase,
    kind: z.literal('session.permission'),
    requestId: z.string().min(1),
    decision: z.enum(['allow', 'deny']),
    optionId: z.string().nullable(),
  }),
  /** Cancels the running turn only; queued prompts stay queued and the next one starts. */
  z.object({ ...commandBase, kind: z.literal('session.cancel') }),
  /**
   * Drops a queued prompt before its turn starts (`prompt.cancelled`). A
   * prompt whose turn already started, or unknown, is rejected.
   */
  z.object({
    ...commandBase,
    kind: z.literal('session.cancel_prompt'),
    /** Command id of the `session.prompt` to drop. */
    promptCommandId: IdSchema,
    actorId: IdSchema.optional(),
  }),
  /** Changes a queued prompt before it starts. Omitted attachments keep the current files. */
  z.object({
    ...commandBase,
    kind: z.literal('session.edit_prompt'),
    promptCommandId: IdSchema,
    actorId: IdSchema,
    text: z.string().min(1).max(MAX_PROMPT_LENGTH),
    attachments: AttachmentListSchema.optional(),
  }),
  /** Sets the complete queue order, provided the same prompts are still waiting. */
  z.object({
    ...commandBase,
    kind: z.literal('session.reorder_prompts'),
    actorId: IdSchema,
    promptCommandIds: PromptQueueOrderSchema,
  }),
  /**
   * Changes the agent settings of a running session. Absent fields keep
   * their value; `null` resets model or effort to the default. Answered by
   * `session.configured`.
   */
  z.object({
    ...commandBase,
    kind: z.literal('session.configure'),
    model: ModelIdSchema.nullable().optional(),
    effort: AgentEffortSchema.nullable().optional(),
    approvalMode: ApprovalModeSchema.optional(),
    /**
     * Agent options to change, absent ones keep their value. Sent only to
     * runners announcing `agent_options`.
     */
    agentOptions: AgentOptionsPatchSchema.optional(),
  }),
  z.object({ ...commandBase, kind: z.literal('session.detach'), reason: z.string() }),
  /**
   * Stops a running background task. The runner answers with `task.ended`
   * (status `stopped`, naming this command). A task that is unknown, already
   * ended or cannot be stopped is rejected. Sent only to runners announcing
   * `tasks`.
   */
  z.object({
    ...commandBase,
    kind: z.literal('session.stop_task'),
    /** Id of the task, as in its `task.started`. */
    taskId: LocalIdSchema,
  }),
  /**
   * Tells the runner that a pull request is now linked to the session: the
   * server opened it (on the agent's `pull_request.requested`, then
   * `requestId` names it, or on the user's request) or found it on the git
   * host. The runner writes `pull_request.linked` and gives the agent's
   * waiting request its answer. Sent only to runners announcing
   * `pull_requests`.
   */
  z.object({
    ...commandBase,
    kind: z.literal('session.link_pull_request'),
    /** The agent's request this answers, or null. */
    requestId: LocalIdSchema.nullable(),
    origin: PullRequestLinkOriginSchema,
    /** Number of the pull request in its repository. */
    number: z.int().min(1),
    title: z.string().max(MAX_PULL_REQUEST_TITLE_LENGTH),
    draft: z.boolean(),
    /** Head branch, as the git host reports it. */
    headRef: GitRefTextSchema,
    /** Base branch, as the git host reports it. */
    baseRef: GitRefTextSchema,
  }),
  /**
   * Tells the runner that the pull request its agent asked for could not be
   * opened. The runner writes `pull_request.failed` and gives the agent's
   * waiting request the error. Sent only to runners announcing
   * `pull_requests`.
   */
  /**
   * Runs a command cue in the session's workspace, as a script run
   * (`script.started` naming this command in its origin, then
   * `script.finished`). Rejected while the session's agent has not started
   * or another command cue runs. Sent only to runners announcing `scripts`.
   */
  z.object({
    ...commandBase,
    kind: z.literal('session.run_script'),
    /** The cue. */
    cueId: IdSchema,
    /** The cue's name, the run's title. */
    title: z.string().min(1).max(MAX_SCRIPT_TITLE_LENGTH),
    /** The cue's command. */
    command: z.string().min(1).max(MAX_SCRIPT_COMMAND_LENGTH),
    /** Time limit, in minutes. */
    timeLimitMinutes: z.int().min(1).max(CUE_SCRIPT_TIME_LIMIT_MINUTES),
  }),
  /**
   * Stops a running command cue: the runner ends its process (`SIGTERM`,
   * then `SIGKILL` after a grace period) and writes `script.finished` with
   * `stopped`. Rejected when the run is unknown or already finished. Sent
   * only to runners announcing `scripts`.
   */
  z.object({
    ...commandBase,
    kind: z.literal('session.stop_script'),
    /** The `session.run_script` command whose run to stop. */
    scriptCommandId: IdSchema,
  }),
  /**
   * Tells the runner that the egress proxy refused a connection of its
   * sandbox (docs/protocol.md, "Network egress"). The runner writes
   * `network.denied` in the session. Sent only to runners announcing
   * `network.denied`, at most once per sandbox, host and port a minute.
   */
  z.object({
    ...commandBase,
    kind: z.literal('session.network_denied'),
    /** Destination host, normalized (`normalizeEgressHost`). */
    host: z.string().min(1).max(255),
    port: z.int().min(1).max(65_535),
  }),
  z.object({
    ...commandBase,
    kind: z.literal('session.fail_pull_request'),
    /** The agent's request this answers. */
    requestId: LocalIdSchema,
    code: PullRequestErrorCodeSchema,
    /** Reason, for the agent and the user. */
    message: z.string().max(MAX_PULL_REQUEST_ERROR_MESSAGE_LENGTH),
  }),
]);

/** A command sent by the server to a runner. */
export type RunnerCommand = z.infer<typeof RunnerCommandSchema>;

/** Kind of a runner command. */
export type RunnerCommandKind = RunnerCommand['kind'];

/** Schema of a message sent by a runner to the server. */
export const RunnerMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('hello'),
    protocolVersion: z.int(),
    sandboxId: IdSchema,
    runnerVersion: z.string(),
    /** Highest seq the runner holds for each session it knows. */
    sessions: z.array(z.object({ sessionId: IdSchema, lastSeq: z.int().min(0) })),
    /** Workspaces that survived independently of the session buffer. */
    recoveryWorkspaces: RecoveryWorkspacesSchema.optional(),
    /** Features this runner supports, see `RUNNER_CAPABILITIES`; absent: none. */
    capabilities: z.array(z.string().min(1).max(100)).max(100).optional(),
  }),
  z.object({
    type: z.literal('events'),
    sessionId: IdSchema,
    /** Consecutive events in increasing seq order. */
    events: z.array(SessionEventSchema).min(1).max(500),
  }),
  EventChunkMessageSchema,
  WorkerUpdateMessageSchema,
  z.object({ type: z.literal('command.ack'), commandId: IdSchema }),
  z.object({ type: z.literal('command.receipts'), commandIds: commandReceiptIds }),
  z.object({
    type: z.literal('command.reject'),
    commandId: IdSchema,
    message: z.string(),
  }),
  WorkspaceResponseMessageSchema,
  HostedSandboxFrameSchema,
  HostedHostFrameSchema,
  OrchestratorRequestMessageSchema,
  BrowserResponseMessageSchema,
  PreviewPortsMessageSchema,
  PreviewReadyMessageSchema,
  PreviewHeadersMessageSchema,
  PreviewAbortMessageSchema,
  PreviewAckMessageSchema,
  PreviewDataMessageSchema,
  PreviewEndMessageSchema,
  RunnerResourceUsageMessageSchema,
]);

/** A message sent by a runner to the server. */
export type RunnerMessage = z.infer<typeof RunnerMessageSchema>;

/** Schema of a message sent by the server to a runner. */
export const ServerMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('welcome'),
    protocolVersion: z.int(),
    sandboxId: IdSchema,
    /** Highest seq stored by the server for each session attached to this sandbox. */
    acked: z.array(z.object({ sessionId: IdSchema, lastSeq: z.int().min(0) })),
    /** Sessions the runner must forget (terminal on the server side). */
    closed: z.array(IdSchema),
    /** This connection supports command receipt reconciliation. */
    commandReceipts: z.literal(true).optional(),
    /**
     * The server requires an admission check before turns of organization
     * sessions start (a project's, or a standalone chat started in one).
     */
    turnAdmission: z.literal(true).optional(),
    /** The server accepts preview snapshots and can open tunnels. */
    preview: z.literal(true).optional(),
    /** The server stores worker reports and structured agent activity. */
    workerUpdates: z.literal(true).optional(),
    /** The server stores `resources.usage` samples: the runner sends them. */
    resourceUsage: z.literal(true).optional(),
  }),
  z.object({
    type: z.literal('ack'),
    sessionId: IdSchema,
    /** Every event of the session with `seq <= upToSeq` is stored. */
    upToSeq: z.int().min(0),
  }),
  z.object({ type: z.literal('command'), command: RunnerCommandSchema }),
  z.object({
    type: z.literal('command.settled'),
    sessionId: IdSchema,
    commandIds: commandReceiptIds,
  }),
  z.object({
    type: z.literal('session.closed'),
    sessionId: IdSchema,
    /** Why the server no longer accepts events for this session. */
    reason: z.string(),
  }),
  z.object({ type: z.literal('error'), code: z.string(), message: z.string() }),
  WorkspaceRequestMessageSchema,
  HostedSandboxReplySchema,
  HostedHostReplySchema,
  OrchestratorResponseMessageSchema,
  BrowserRequestMessageSchema,
  PreviewOpenMessageSchema,
  PreviewAbortMessageSchema,
  PreviewAckMessageSchema,
  PreviewDataMessageSchema,
  PreviewEndMessageSchema,
]);

/** A message sent by the server to a runner. */
export type ServerMessage = z.infer<typeof ServerMessageSchema>;

/**
 * Decodes and validates a runner → server frame.
 *
 * @param raw - Text frame received on the WebSocket.
 * @returns The validated message.
 * @throws SyntaxError when the frame is not JSON; ZodError when it is not a valid message.
 */
export function parseRunnerMessage(raw: string): RunnerMessage {
  return RunnerMessageSchema.parse(JSON.parse(raw));
}

/**
 * Decodes and validates a server → runner frame.
 *
 * @param raw - Text frame received on the WebSocket.
 * @returns The validated message.
 * @throws SyntaxError when the frame is not JSON; ZodError when it is not a valid message.
 */
export function parseServerMessage(raw: string): ServerMessage {
  return ServerMessageSchema.parse(JSON.parse(raw));
}

/**
 * Tells whether a peer's wire protocol can talk to this build.
 * Product versions are informational. Optional features use advertised capabilities.
 *
 * @param version - Version announced by the peer.
 * @returns True when compatible.
 */
export function isCompatibleProtocol(version: number): boolean {
  return version === PROTOCOL_VERSION;
}
