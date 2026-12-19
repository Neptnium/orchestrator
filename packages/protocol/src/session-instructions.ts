import { z } from 'zod';
import { SessionRoleSchema } from './session-meta.js';

/*
 * What a session's agent was told beyond the built-in instructions
 * (docs/protocol.md, "Session instructions"): the parts captured when the
 * session was created, each shown only to who may read it.
 */

/** The captured parts of a session's instructions, in the order the agent reads them. */
export const SESSION_INSTRUCTION_PARTS = ['organization', 'context', 'memory'] as const;

/** A captured part. */
export const SessionInstructionPartSchema = z.enum(SESSION_INSTRUCTION_PARTS);

/** A captured part. */
export type SessionInstructionPart = z.infer<typeof SessionInstructionPartSchema>;

/**
 * Answer of `GET /api/sessions/:id/instructions`.
 *
 * @remarks
 * Each part is the Markdown the agent received (empty when it received
 * none), or null when the caller may not read it: the organization's
 * instructions need `organization.agent_instructions.read`, the context
 * block `organization.context.read`, the memory block `project.memory.read`;
 * both project parts also need read access to the project itself (a Watch
 * grant or share link of the session alone is not enough). `hidden` lists
 * the parts withheld. The built-in instructions follow from
 * `role` (`builtInAgentInstructions`). The text was redacted of the server's
 * known secrets when captured.
 */
export const SessionInstructionsSchema = z.object({
  role: SessionRoleSchema,
  organization: z.string().nullable(),
  context: z.string().nullable(),
  memory: z.string().nullable(),
  hidden: z.array(SessionInstructionPartSchema),
});

/** What a session's agent was told. */
export type SessionInstructions = z.infer<typeof SessionInstructionsSchema>;

/** Route of a session's captured instructions. */
export const SESSION_INSTRUCTIONS_ROUTE = '/api/sessions/:id/instructions';

/**
 * Builds the path of a session's captured instructions.
 *
 * @param sessionId - Session.
 * @returns The path.
 */
export function sessionInstructionsPath(sessionId: string): string {
  return SESSION_INSTRUCTIONS_ROUTE.replace(':id', encodeURIComponent(sessionId));
}
