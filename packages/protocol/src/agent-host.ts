import { z } from 'zod';
import { AgentInstructionsMarkdownSchema } from './organizations.js';
import { SessionRoleSchema } from './session-meta.js';
import { ModelGatewayTokenSchema } from './model-gateway.js';
import { IdSchema, MAX_PROMPT_LENGTH } from './common.js';

/** Where the session's agent process runs. */
export const AgentExecutionModeSchema = z.enum(['in_sandbox', 'agent_host']);

/** Location of a session's agent process. */
export type AgentExecutionMode = z.infer<typeof AgentExecutionModeSchema>;

/** Outbound WebSocket endpoint for the agent host service. */
export const AGENT_HOST_WS_PATH = '/api/runner/agent-host';

/** Capability required for a sandbox runner attached to a hosted session. */
export const AGENT_HOST_CAPABILITY = 'agent_host';

/** Largest UTF-8 tool result sent back to the agent host. */
export const AGENT_HOST_TOOL_BYTES = 16_384;

/** Tool invocations understood by a workspace runner. All paths are workspace-relative. */
export const HostedToolSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('list'), path: z.string().max(1024).optional() }),
  z.object({ kind: z.literal('read'), path: z.string().min(1).max(1024) }),
  z.object({
    kind: z.literal('write'),
    path: z.string().min(1).max(1024),
    text: z.string().max(4096),
  }),
  z.object({
    kind: z.literal('edit'),
    path: z.string().min(1).max(1024),
    oldText: z.string().min(1).max(4096),
    newText: z.string().max(4096),
  }),
  z.object({ kind: z.literal('shell'), command: z.string().min(1).max(4096) }),
  z.object({ kind: z.literal('search'), text: z.string().min(1).max(512) }),
  z.object({ kind: z.literal('exec'), argv: z.array(z.string().max(1024)).min(1).max(16) }),
]);

/** Tool invocation from an agent process to its workspace. */
export type HostedTool = z.infer<typeof HostedToolSchema>;

/** One step of a hosted turn, written only by its leased host connection. */
export const HostedStepSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('tool'), callId: IdSchema, tool: HostedToolSchema }),
  z.object({
    kind: z.literal('done'),
    text: z.string().max(4096),
    checkpoint: z.string().max(4096).optional(),
  }),
  z.object({ kind: z.literal('failed'), reason: z.string().max(256).optional() }),
]);

/** Output of the isolated process. Readiness is consumed by the host supervisor. */
export const HostedProcessStepSchema = z.union([
  HostedStepSchema,
  z.object({
    kind: z.literal('ready'),
    /** The verified turn uses the private CLAUDE.md because ACP append was unavailable. */
    instructionsFromFile: z.literal(true).optional(),
  }),
]);

/** A readiness signal, workspace tool call, or terminal result from an isolated process. */
export type HostedProcessStep = z.infer<typeof HostedProcessStepSchema>;

/** A tool call or terminal reply from the host. */
export type HostedStep = z.infer<typeof HostedStepSchema>;

/** Result of one tool invocation, including a rejected permission request. */
export const HostedToolAnswerSchema = z.object({
  callId: IdSchema,
  ok: z.boolean(),
  output: z.string().max(AGENT_HOST_TOOL_BYTES),
});

/** Bounded reply from the workspace. */
export type HostedToolAnswer = z.infer<typeof HostedToolAnswerSchema>;

/** Input to a confined hosted process. The fake checkpoint is conversation text. */
export const HostedTurnInputSchema = z.object({
  text: z.string().max(MAX_PROMPT_LENGTH),
  checkpoint: z.string().max(4096).nullable(),
});

/** Server-captured user instructions for a leased hosted Claude turn. */
export const HostedAgentInstructionsSchema = z.object({
  role: SessionRoleSchema,
  markdown: AgentInstructionsMarkdownSchema,
  /** Whether the workspace's shell can invoke the worker command. */
  workers: z.boolean().optional(),
});

const turn = { sessionId: IdSchema, turnId: IdSchema };
const begin = { ...turn, ...HostedTurnInputSchema.shape };

/** Request from the sandbox runner, scoped to the current session and container generation. */
export const HostedSandboxMessageSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('start'), ...begin }),
  z.object({ action: z.literal('poll'), ...turn }),
  z.object({ action: z.literal('answer'), ...turn, answer: HostedToolAnswerSchema }),
  z.object({ action: z.literal('close'), ...turn }),
]);

/** Envelope used by a sandbox runner on its regular connection. */
export const HostedSandboxFrameSchema = z.object({
  type: z.literal('agent_host.sandbox'),
  request: HostedSandboxMessageSchema,
});

/** A sandbox runner's request to the agent host gateway. */
export type HostedSandboxMessage = z.infer<typeof HostedSandboxMessageSchema>;

/** Current mailbox state, returned to the runner that owns the turn. */
export const HostedSandboxReplySchema = z.object({
  type: z.literal('agent_host.sandbox_reply'),
  ...turn,
  step: HostedStepSchema.nullable(),
});

/** Message from the authenticated agent host process supervisor. */
export const HostedHostMessageSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('claim'), claude: z.literal(true).optional() }),
  z.object({ action: z.literal('poll'), ...turn }),
  z.object({ action: z.literal('ready'), ...turn }),
  z.object({ action: z.literal('step'), ...turn, step: HostedStepSchema }),
]);

/** Envelope used by a service connected to the agent host endpoint. */
export const HostedHostFrameSchema = z.object({
  type: z.literal('agent_host.host'),
  request: HostedHostMessageSchema,
});

/** One request to lease or advance a hosted turn. */
export type HostedHostMessage = z.infer<typeof HostedHostMessageSchema>;

/** Reply to a host request. The sandbox identity is assigned by the gateway. */
export const HostedHostReplySchema = z.object({
  type: z.literal('agent_host.host_reply'),
  turn: z
    .object({
      ...begin,
      sandboxId: IdSchema,
      driver: z.enum(['fake', 'claude-code']).default('fake'),
      model: z.string().nullable().optional(),
      instructions: HostedAgentInstructionsSchema.optional(),
    })
    .nullable(),
  credential: ModelGatewayTokenSchema.optional(),
  answer: HostedToolAnswerSchema.nullable(),
  active: z.boolean(),
});
