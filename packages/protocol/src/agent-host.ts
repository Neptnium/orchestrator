import { z } from 'zod';

/**
 * Where a session's agent process ran. Sessions always run `in_sandbox`: the
 * `agent_host` mode was removed, and the value is kept only so that the
 * organization policy field that still lists it parses until that field goes.
 */
export const AgentExecutionModeSchema = z.enum(['in_sandbox', 'agent_host']);

/** Location of a session's agent process, see {@link AgentExecutionModeSchema}. */
export type AgentExecutionMode = z.infer<typeof AgentExecutionModeSchema>;
