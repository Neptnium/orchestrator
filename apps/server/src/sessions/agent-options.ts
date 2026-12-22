import { BadRequestException } from '@nestjs/common';
import { sql } from 'kysely';
import { z } from 'zod';
import {
  type AgentDriverId,
  type AgentModel,
  AgentModelSchema,
  type AgentOptions,
  agentOptionsProblem,
  normalizeAgentOptions,
} from '@app/protocol';
import type { DbOrTx } from '../db/database.js';

/*
 * Checks of the agent options (fast mode, Ultracode, auto-compact window) a
 * session asks for, against what its driver's catalog advertises.
 */

/**
 * The `agentOptions` field of a session summary or a `session.attach`.
 *
 * @param stored - The session's `agent_options` column (absent in a partial row).
 * @returns `{ agentOptions }` when an option is on, else nothing: an absent
 *   field means none, and summaries of sessions without options keep their shape.
 */
export function agentOptionsField(stored: AgentOptions | null | undefined): {
  agentOptions?: AgentOptions;
} {
  const agentOptions = normalizeAgentOptions(stored);
  return Object.keys(agentOptions).length === 0 ? {} : { agentOptions };
}

/**
 * Finds a model in a catalog.
 *
 * @param models - The catalog.
 * @param model - The model asked for; null: the catalog's default.
 * @returns Its entry, or undefined when the catalog does not list it.
 */
export function catalogModel(
  models: readonly AgentModel[],
  model: string | null,
): AgentModel | undefined {
  return model === null
    ? models.find(({ isDefault }) => isDefault)
    : models.find(({ id }) => id === model);
}

/**
 * Normalizes the agent options a session asks for and refuses those its
 * driver or model does not take.
 *
 * @remarks
 * A model the catalog does not list (or a catalog not reported yet) is
 * checked against the driver only: the runner then refuses what the agent
 * does not take, with an `agent.error`.
 *
 * @param driver - The session's driver.
 * @param models - The driver's catalog.
 * @param model - The session's model; null: the default.
 * @param requested - Options asked for.
 * @returns The options that are on.
 * @throws BadRequestException naming the first option that is not accepted.
 */
export function requireAgentOptions(
  driver: AgentDriverId,
  models: readonly AgentModel[],
  model: string | null,
  requested: AgentOptions | null | undefined,
): AgentOptions {
  const options = normalizeAgentOptions(requested);
  if (Object.keys(options).length === 0) return options;
  const problem = agentOptionsProblem(driver, catalogModel(models, model), options);
  if (problem !== null) throw new BadRequestException(problem);
  return options;
}

const ModelReportSchema = z.object({
  currentModelId: z.string().nullable().optional(),
  models: z.array(AgentModelSchema).default([]),
});

/**
 * The catalog a session's runner last reported (`agent.models`).
 *
 * @remarks
 * The session's own report, not the catalog stored per account or owner:
 * those are shared by sessions and overwritten, and the Claude driver learns
 * a model's fast mode and Ultracode only once the session selected it.
 *
 * @param db - Database or transaction.
 * @param sessionId - The session.
 * @returns The reported models, empty when the session reported none.
 */
export async function sessionModelReport(db: DbOrTx, sessionId: string): Promise<AgentModel[]> {
  const { rows } = await sql<{ payload: unknown }>`
    select payload from session_events
    where session_id = ${sessionId} and type = 'agent.models'
    order by seq desc limit 1
  `.execute(db);
  return ModelReportSchema.safeParse(rows[0]?.payload).data?.models ?? [];
}
