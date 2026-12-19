import {
  MAX_ALWAYS_INCLUDE_BYTES,
  MAX_CONTEXT_DOCUMENT_BYTES,
  MAX_CONTEXT_TITLE_LENGTH,
  utf8Bytes,
  type ContextDocumentInput,
} from '@app/protocol';
import { sql, type Expression, type SqlBool } from 'kysely';
import { apiError } from '../common/api-error.js';
import { secrets } from '../common/secrets.js';
import type { DbOrTx, Tx } from '../db/database.js';

/** Days a read row is kept; the page counts the last seven. */
const READ_RETENTION_DAYS = 8;

/**
 * Serializes the writes that count an organization's documents (cap), keyed
 * on the canonical (lower-case) organization id.
 *
 * @param tx - Transaction.
 * @param organizationId - Organization.
 */
export async function lockOrganizationContext(tx: Tx, organizationId: string): Promise<void> {
  await sql`select pg_advisory_xact_lock(hashtextextended(${`context:${organizationId.toLowerCase()}`}, 0))`.execute(
    tx,
  );
}

/**
 * Redacts a document's title and body with the server's redactor and
 * checks the redacted text still fits: a replacement can be longer than
 * the secret it hides.
 *
 * @param input - Validated document.
 * @returns The title and body to store.
 * @throws HttpException 400 `context_too_large` when the redacted text no longer fits.
 */
export function redactDocument(
  input: Pick<ContextDocumentInput, 'title' | 'body' | 'alwaysInclude'>,
): {
  title: string;
  body: string;
} {
  const title = secrets.redact(input.title);
  const body = secrets.redact(input.body);
  const limit = input.alwaysInclude ? MAX_ALWAYS_INCLUDE_BYTES : MAX_CONTEXT_DOCUMENT_BYTES;
  if (Array.from(title).length > MAX_CONTEXT_TITLE_LENGTH || utf8Bytes(body) > limit) {
    throw apiError(400, 'With secrets redacted, the document no longer fits. Shorten it.', {
      code: 'context_too_large',
    });
  }
  return { title, body };
}

/**
 * Predicate of the documents a project's agents get: scope `all`, or the
 * project is in the scope. The documents table must be aliased `document`.
 *
 * @param projectId - Project.
 * @returns SQL predicate.
 */
export function inProjectScope(projectId: string): Expression<SqlBool> {
  return sql<SqlBool>`(document.scope_kind = 'all' or exists (
    select 1 from context_document_projects as scoped
    where scoped.document_id = document.id and scoped.project_id = ${projectId}
  ))`;
}

/**
 * The documents a project's agents get, "always include" first, then the
 * most recently updated.
 *
 * @param db - Connection or transaction.
 * @param organizationId - The project's organization.
 * @param projectId - Project.
 * @returns The documents.
 */
export function documentsInScope(db: DbOrTx, organizationId: string, projectId: string) {
  return db
    .selectFrom('context_documents as document')
    .select([
      'document.id',
      'document.title',
      'document.tags',
      'document.body',
      'document.always_include',
      'document.version',
    ])
    .where('document.organization_id', '=', organizationId)
    .where(inProjectScope(projectId))
    .orderBy('document.always_include', 'desc')
    .orderBy('document.updated_at', 'desc')
    .orderBy('document.id');
}

/**
 * The documents a new session's index lists, in the order of
 * {@link documentsInScope}, with the body of "always include" documents
 * only (an empty body for the others, which the index never prints).
 *
 * @param db - Connection or transaction.
 * @param organizationId - The project's organization.
 * @param projectId - Project.
 * @returns The query.
 */
export function documentIndexInScope(db: DbOrTx, organizationId: string, projectId: string) {
  return db
    .selectFrom('context_documents as document')
    .select([
      'document.id',
      'document.title',
      'document.tags',
      'document.always_include',
      sql<string>`case when document.always_include then document.body else '' end`.as('body'),
    ])
    .where('document.organization_id', '=', organizationId)
    .where(inProjectScope(projectId))
    .orderBy('document.always_include', 'desc')
    .orderBy('document.updated_at', 'desc')
    .orderBy('document.id');
}

/**
 * Records an agent read and prunes the document's old reads.
 *
 * @param db - Connection or transaction.
 * @param documentId - Document read.
 * @param sessionId - Session that read it.
 */
export async function recordRead(db: DbOrTx, documentId: string, sessionId: string): Promise<void> {
  await db
    .insertInto('context_document_reads')
    .values({ document_id: documentId, session_id: sessionId })
    .execute();
  await db
    .deleteFrom('context_document_reads')
    .where('document_id', '=', documentId)
    .where('read_at', '<', sql<Date>`now() - make_interval(days => ${READ_RETENTION_DAYS})`)
    .execute();
}

/**
 * The text around the first match of a word, on one line.
 *
 * @param body - Document body.
 * @param words - Search words.
 * @returns About 160 characters around the match, or the start of the body.
 */
export function snippet(body: string, words: readonly string[]): string {
  const lower = body.toLowerCase();
  const at = Math.max(
    0,
    Math.min(
      ...words.map((word) => {
        const index = lower.indexOf(word.toLowerCase());
        return index === -1 ? Number.POSITIVE_INFINITY : index;
      }),
      body.length,
    ),
  );
  const start = Math.max(0, at - 60);
  const text = body
    .slice(start, start + 160)
    .replace(/\s+/g, ' ')
    .trim();
  return `${start > 0 ? '…' : ''}${text}${start + 160 < body.length ? '…' : ''}`;
}
