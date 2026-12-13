import { MAX_ORCHESTRATOR_RESTART_CONTEXT } from '@app/protocol';
import { sql } from 'kysely';
import type { Tx } from '../db/database.js';

const MAX_CONTEXT_TURNS = 8;
const MAX_PROMPT_TEXT = 3000;
const CHUNK_PAGE_SIZE = 128;

interface ContextTurn {
  seq: number;
  next_seq: number | null;
  turn_id: string;
  prompt: string;
}

interface ContextMessage {
  role: 'user' | 'assistant';
  text: string;
}

/**
 * Builds a bounded excerpt from recent user turns. Reserve room for each prompt
 * before reading its reply, so long or finely chunked replies cannot hide what
 * the user asked. The full history stays in the append-only log.
 *
 * @param tx - Transaction holding the conversation row lock.
 * @param sessionId - Conversation being restarted.
 * @returns JSON messages, or undefined when no user turn is available.
 */
export async function readRestartContext(tx: Tx, sessionId: string): Promise<string | undefined> {
  const { rows: turns } = await sql<ContextTurn>`
    select started.seq, started.payload->>'turnId' as turn_id, prompt.text as prompt,
      (select min(boundary.seq) from session_events boundary
       where boundary.session_id = started.session_id
         and boundary.type = 'turn.started' and boundary.seq > started.seq) as next_seq
    from session_events started
    join lateral (
      select left(message.payload->>'text', ${MAX_PROMPT_TEXT}) as text
      from session_events message
      where message.session_id = started.session_id and message.seq < started.seq
        and message.type = 'user.message' and not (message.payload ? 'source')
        and message.payload->>'commandId' = started.payload->>'commandId'
      order by message.seq desc
      limit 1
    ) prompt on true
    where started.session_id = ${sessionId} and started.type = 'turn.started'
    order by started.seq desc
    limit ${MAX_CONTEXT_TURNS}
  `.execute(tx);

  const messages: ContextMessage[] = [];
  for (const turn of turns) {
    const budget = MAX_ORCHESTRATOR_RESTART_CONTEXT - JSON.stringify(messages).length - 1;
    const prompt = fitMessage('user', turn.prompt, budget);
    if (prompt === null) break;
    const replyBudget = budget - JSON.stringify(prompt).length - 1;
    const reply = fitMessage(
      'assistant',
      await readReply(tx, sessionId, turn, replyBudget),
      replyBudget,
    );
    messages.unshift(prompt, ...(reply === null ? [] : [reply]));
  }
  return messages.length === 0 ? undefined : JSON.stringify(messages);
}

/**
 * Reads the tail of one reply in pages, bounded by characters.
 *
 * @param tx - Conversation transaction.
 * @param sessionId - Session whose events to read.
 * @param turn - Turn and its event boundaries.
 * @param budget - Maximum raw UTF-16 code units to collect.
 * @returns Reply text in stream order, or an empty string.
 */
async function readReply(
  tx: Tx,
  sessionId: string,
  turn: ContextTurn,
  budget: number,
): Promise<string> {
  const chunks: string[] = [];
  let before = turn.next_seq;
  let remaining = budget;
  while (remaining > 0) {
    let query = tx
      .selectFrom('session_events')
      .select(['seq', sql<string>`right(payload->>'text', ${remaining})`.as('text')])
      .where('session_id', '=', sessionId)
      .where('type', '=', 'assistant.delta')
      .where(sql<string>`payload->>'turnId'`, '=', turn.turn_id)
      .where('seq', '>', turn.seq);
    if (before !== null) query = query.where('seq', '<', before);
    const page = await query.orderBy('seq', 'desc').limit(CHUNK_PAGE_SIZE).execute();

    for (const chunk of page) {
      const excerpt = chunk.text.slice(-remaining);
      chunks.push(excerpt);
      remaining -= excerpt.length;
      if (remaining === 0) break;
    }
    const last = page.at(-1);
    if (last === undefined || page.length < CHUNK_PAGE_SIZE) break;
    before = last.seq;
  }
  return chunks.reverse().join('');
}

/**
 * Fits one message within the remaining budget, including JSON escaping.
 *
 * @param role - Speaker and truncation direction.
 * @param text - Message to include.
 * @param budget - Maximum UTF-16 code units for the serialized message.
 * @returns The fitted message, or null when no text fits.
 */
function fitMessage(
  role: ContextMessage['role'],
  text: string,
  budget: number,
): ContextMessage | null {
  const availableText = budget - JSON.stringify({ role, text: '' }).length;
  let length = Math.min(text.length, availableText);
  while (length > 0) {
    const excerpt = role === 'user' ? text.slice(0, length) : text.slice(-length);
    const escapedLength = JSON.stringify(excerpt).length - 2;
    if (escapedLength <= availableText) return { role, text: excerpt };
    length = Math.floor((length * availableText) / escapedLength);
  }
  return null;
}
