import {
  IssueReferenceLookupSchema,
  MAX_ISSUE_REFERENCE_LOOKUPS,
  type IssueReference,
} from '@app/protocol';
import { queryOptions } from '@tanstack/react-query';
import { apiJson } from '../../../lib/http';

type Resolve = (reference: IssueReference | null) => void;

const pending = new Map<string, Map<string, Resolve[]>>();

async function flush(sessionId: string, waiting: Map<string, Resolve[]>): Promise<void> {
  pending.delete(sessionId);
  const items = [...waiting];
  for (let offset = 0; offset < items.length; offset += MAX_ISSUE_REFERENCE_LOOKUPS) {
    const batch = items.slice(offset, offset + MAX_ISSUE_REFERENCE_LOOKUPS);
    const query = new URLSearchParams(batch.map(([ref]) => ['ref', ref]));
    let references: (IssueReference | null)[] | undefined;
    try {
      references = await apiJson(
        'GET',
        `/api/sessions/${encodeURIComponent(sessionId)}/issues/lookup?${query.toString()}`,
        IssueReferenceLookupSchema,
      );
    } catch {
      // Refused or unreachable: the chips keep what the text itself says.
    }
    batch.forEach(([, resolve], index) => {
      for (const receive of resolve) receive(references?.[index] ?? null);
    });
  }
}

/**
 * Resolves the identity and state of a referenced issue. The lookups asked
 * for in the same turn (every reference chip of a document that has just
 * been drawn) leave together, in one request per session: never one request
 * per chip. The server reads identity only, never an issue's body or comments.
 *
 * @param sessionId - The session whose repository or linked tracker holds the issue.
 * @param ref - Issue number or tracker key.
 * @returns The reference, or null when it is absent, not readable, or the
 *   request failed.
 */
export function lookupIssueReference(
  sessionId: string,
  ref: string,
): Promise<IssueReference | null> {
  let batch = pending.get(sessionId);
  if (batch === undefined) {
    const waiting = new Map<string, Resolve[]>();
    pending.set(sessionId, waiting);
    queueMicrotask(() => {
      void flush(sessionId, waiting);
    });
    batch = waiting;
  }
  return new Promise((resolve) => {
    const waiting = batch.get(ref);
    if (waiting === undefined) batch.set(ref, [resolve]);
    else waiting.push(resolve);
  });
}

/**
 * Query of one reference chip's issue (`GET /api/sessions/:id/issues/lookup`,
 * batched by {@link lookupIssueReference}).
 *
 * @param sessionId - Session id.
 * @param ref - Issue number or tracker key.
 * @param enabled - False until the chip may ask (its text's bound, the reader's interest).
 * @returns Query options; the data is the reference, or null.
 */
export function issueReferenceQuery(sessionId: string, ref: string, enabled: boolean) {
  return queryOptions({
    queryKey: ['issue-reference', sessionId, ref] as const,
    queryFn: () => lookupIssueReference(sessionId, ref),
    enabled,
    // The server keeps each answer for 30 seconds.
    staleTime: 30_000,
    retry: false,
    refetchOnWindowFocus: false,
  });
}
