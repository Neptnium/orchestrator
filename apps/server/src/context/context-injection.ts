import { randomBytes } from 'node:crypto';
import {
  appendContextBlock,
  MAX_AGENT_INSTRUCTIONS_BYTES,
  renderContextBlock,
} from '@app/protocol';
import { sql } from 'kysely';
import type { Tx } from '../db/database.js';
import { documentIndexInScope } from './context-store.js';

/** Documents read for the index: more than its budget can list. */
const INDEX_CANDIDATES = 300;

/**
 * Appends the organization context block to a new session's captured
 * instructions (`sessions.agent_instructions`), in the transaction that
 * creates the session, before any project memory block.
 *
 * @remarks
 * Nothing is appended for a project-less session or when no document of
 * the organization is in the project's scope. The block lists the titles
 * and includes the "always include" documents in full, between markers
 * with a random nonce drawn here (`contextMarkers`), so the runner renders
 * it as its own section. When the instructions leave no room in
 * {@link MAX_AGENT_INSTRUCTIONS_BYTES}, the session starts without it.
 *
 * @param tx - Transaction creating the session.
 * @param sessionId - New session.
 * @param captured - The instructions captured so far.
 * @returns The instructions to pass on.
 */
export async function appendOrganizationContext(
  tx: Tx,
  sessionId: string,
  captured: string,
): Promise<string> {
  const session = await tx
    .selectFrom('sessions')
    .innerJoin('projects', 'projects.id', 'sessions.project_id')
    .select(['projects.id as project_id', 'projects.organization_id'])
    .where('sessions.id', '=', sessionId)
    .executeTakeFirst();
  if (session === undefined) return captured;
  const documents = await documentIndexInScope(tx, session.organization_id, session.project_id)
    .limit(INDEX_CANDIDATES)
    .execute();
  const block = renderContextBlock(
    documents.map((document) => ({
      id: document.id,
      title: document.title,
      tags: document.tags,
      alwaysInclude: document.always_include,
      body: document.body,
    })),
  );
  if (block === null) return captured;
  const suffix = appendContextBlock(
    captured,
    block.markdown,
    randomBytes(16).toString('hex'),
  ).slice(captured.length);
  const updated = await tx
    .updateTable('sessions')
    .set({ agent_instructions: sql<string>`agent_instructions || ${suffix}` })
    .where('id', '=', sessionId)
    .where(
      sql<boolean>`octet_length(agent_instructions) + octet_length(${suffix}) <= ${MAX_AGENT_INSTRUCTIONS_BYTES}`,
    )
    .returning('agent_instructions')
    .executeTakeFirst();
  return updated?.agent_instructions ?? captured;
}
