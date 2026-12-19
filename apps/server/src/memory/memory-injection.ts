import { randomBytes } from 'node:crypto';
import {
  appendProjectMemory as appendBlock,
  MAX_AGENT_INSTRUCTIONS_BYTES,
  PROJECT_MEMORY_INJECTION_BUDGET,
  renderProjectMemoryBlock,
} from '@app/protocol';
import { sql } from 'kysely';
import type { Tx } from '../db/database.js';
import { activeEntries, markUsed, memoryModes } from './memory-store.js';

/** Candidates read for the block: more than can fit, so short entries fill the budget. */
const INJECTION_CANDIDATES = 200;

/**
 * Appends the project memory block to a new session's captured
 * instructions (`sessions.agent_instructions`), in the transaction that
 * creates the session.
 *
 * @remarks
 * Nothing is appended for a project-less session or when the project's
 * effective mode is `off`. The block sits between markers with a random
 * nonce drawn here (`projectMemoryMarkers`),
 * so the runner renders it as its own section after the organization's
 * instructions. When the organization's instructions leave no room in
 * {@link MAX_AGENT_INSTRUCTIONS_BYTES}, the session starts without the
 * block. The included entries' `last_used_at` is set, which keeps entries
 * that sessions receive near the top.
 *
 * @param tx - Transaction creating the session.
 * @param sessionId - New session.
 * @param captured - The instructions captured so far.
 * @returns The instructions to send to the runner.
 */
export async function appendProjectMemory(
  tx: Tx,
  sessionId: string,
  captured: string,
): Promise<string> {
  const session = await tx
    .selectFrom('sessions')
    .select('project_id')
    .where('id', '=', sessionId)
    .executeTakeFirst();
  if (session?.project_id == null) return captured;
  const modes = await memoryModes(tx, session.project_id);
  if (modes === undefined || modes.effectiveMode === 'off') return captured;
  const candidates = await activeEntries(tx, session.project_id, INJECTION_CANDIDATES);
  const { markdown, included } = renderProjectMemoryBlock(
    modes.effectiveMode,
    candidates,
    PROJECT_MEMORY_INJECTION_BUDGET,
  );
  const suffix = appendBlock(captured, markdown, randomBytes(16).toString('hex')).slice(
    captured.length,
  );
  const updated = await tx
    .updateTable('sessions')
    .set({ agent_instructions: sql<string>`agent_instructions || ${suffix}` })
    .where('id', '=', sessionId)
    .where(
      sql<boolean>`octet_length(agent_instructions) + octet_length(${suffix}) <= ${MAX_AGENT_INSTRUCTIONS_BYTES}`,
    )
    .returning('agent_instructions')
    .executeTakeFirst();
  if (updated === undefined) return captured;
  await markUsed(tx, included);
  return updated.agent_instructions;
}
