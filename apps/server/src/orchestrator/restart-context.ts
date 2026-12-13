import { MAX_ORCHESTRATOR_RESTART_CONTEXT } from '@app/protocol';
import { sql } from 'kysely';
import type { Tx } from '../db/database.js';

const MAX_CONTEXT_EVENTS = 128;
const MAX_EVENT_TEXT = 3000;

/**
 * Builds a bounded excerpt for the new agent process from prior assistant
 * text and user prompts that started a turn. Consecutive assistant chunks
 * share a single entry. The full history stays in the append-only log.
 *
 * @param tx - Transaction holding the conversation row lock.
 * @param sessionId - Conversation being restarted.
 * @returns JSON messages, or undefined when no text from an earlier turn is available.
 */
export async function readRestartContext(tx: Tx, sessionId: string): Promise<string | undefined> {
  const events = await tx
    .selectFrom('session_events')
    .select([
      'type',
      sql<string | null>`left(payload->>'text', ${MAX_EVENT_TEXT})`.as('text'),
      sql<string | null>`payload->>'commandId'`.as('command_id'),
      sql<string | null>`payload->>'source'`.as('source'),
    ])
    .where('session_id', '=', sessionId)
    .where('type', 'in', ['user.message', 'turn.started', 'assistant.delta'])
    .orderBy('seq', 'desc')
    .limit(MAX_CONTEXT_EVENTS)
    .execute();
  const started = new Set(
    events.filter(({ type }) => type === 'turn.started').map((event) => event.command_id),
  );
  const messages: { role: 'user' | 'assistant'; text: string }[] = [];
  let context: string | undefined;
  for (const event of events) {
    if (!event.text) continue;
    if (event.type === 'user.message' && (!started.has(event.command_id) || event.source !== null))
      continue;
    const role = event.type === 'user.message' ? 'user' : 'assistant';
    const previous = messages[0];
    if (role === 'assistant' && previous?.role === role) previous.text = event.text + previous.text;
    else messages.unshift({ role, text: event.text });
    const serialized = JSON.stringify(messages);
    if (serialized.length > MAX_ORCHESTRATOR_RESTART_CONTEXT) break;
    context = serialized;
  }
  return context;
}
