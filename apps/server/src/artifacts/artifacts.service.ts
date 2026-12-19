import {
  projectVisibility,
  requireSessionWriteAccess,
  sessionVisibility,
  sessionWriteAccess,
} from '../organizations/resource-membership.js';
import { createHash, randomUUID } from 'node:crypto';
import { STATUS_CODES } from 'node:http';
import { HttpException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import {
  ARTIFACT_UPLOAD_HTTP_STATUS,
  artifactBlobKey,
  isTerminalSessionStatus,
  MAX_ARTIFACT_BYTES,
  MAX_ARTIFACTS_PER_SESSION,
  type Artifact,
  type ArtifactCatalogPage,
  type ArtifactCatalogQuerySchema,
  type ArtifactListQuerySchema,
  type ArtifactPage,
  type ArtifactUploadError,
  type ArtifactUploadErrorCode,
  type ArtifactUploadQuery,
} from '@app/protocol';
import type { Request } from 'express';
import { sql, type Selectable } from 'kysely';
import type { z } from 'zod';
import { BLOB_STORE, BlobLimitError, type BlobStore } from '../blob/blob-store.js';
import { DATABASE, type Db, type DbOrTx } from '../db/database.js';
import type { ArtifactsTable } from '../db/schema.js';
import { BlobCleanupService } from '../jobs/blob-cleanup.service.js';
import { SandboxesService } from '../sandboxes/sandboxes.service.js';
import { redactArtifact } from './artifact-metadata.js';

type ArtifactRow = Selectable<ArtifactsTable> & { project_id: string | null };

const uploadMessages: Record<ArtifactUploadErrorCode, string> = {
  unauthorized: 'A valid runner token is required',
  token_superseded: 'The runner token belongs to an earlier generation of its sandbox',
  insufficient_scope: 'The runner token lacks the events scope',
  not_found: 'Session not found',
  session_closed: 'Session has ended',
  too_large: 'Artifact exceeds 100 MiB',
  size_mismatch: 'The body must match its Content-Length',
  digest_mismatch: 'The body does not match its SHA-256 digest',
  limit_reached: 'Artifact quota reached',
  internal: 'Could not store the artifact',
};

function uploadError(code: ArtifactUploadErrorCode): HttpException {
  const statusCode = ARTIFACT_UPLOAD_HTTP_STATUS[code];
  const body: ArtifactUploadError = {
    code,
    statusCode,
    error: STATUS_CODES[statusCode] ?? code,
    message: uploadMessages[code],
  };
  return new HttpException(body, statusCode);
}

function toArtifact(row: ArtifactRow): Artifact {
  return {
    id: row.id,
    sessionId: row.session_id,
    projectId: row.project_id,
    name: row.name,
    mediaType: row.media_type,
    size: row.size,
    sha256: row.sha256,
    createdAt: row.created_at.toISOString(),
  };
}

async function* verifiedBytes(
  request: Request,
  size: number,
  sha256: string,
): AsyncGenerator<Buffer> {
  const hash = createHash('sha256');
  let read = 0;
  try {
    for await (const chunk of request.iterator({
      destroyOnReturn: false,
    }) as AsyncIterable<Buffer>) {
      read += chunk.length;
      if (read > MAX_ARTIFACT_BYTES) throw uploadError('too_large');
      if (read > size) throw uploadError('size_mismatch');
      hash.update(chunk);
      yield chunk;
    }
  } catch (error) {
    if (error instanceof HttpException) throw error;
    throw uploadError('size_mismatch');
  }
  if (read !== size) throw uploadError('size_mismatch');
  if (hash.digest('hex') !== sha256) throw uploadError('digest_mismatch');
}

/** Stores uploaded artifacts and reads them within the caller's session access. */
@Injectable()
export class ArtifactsService {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(BLOB_STORE) private readonly blobs: BlobStore,
    @Inject(BlobCleanupService) private readonly cleanup: BlobCleanupService,
    @Inject(SandboxesService) private readonly sandboxes: SandboxesService,
  ) {}

  /**
   * Authenticates a runner (a token with the `events` scope, of its
   * sandbox's current generation) and streams its artifact into the blob store.
   * @param sessionId - Session named by the runner.
   * @param query - Parsed upload metadata.
   * @param request - HTTP request carrying the token and bytes.
   * @returns The stored artifact and whether it already existed.
   */
  async upload(sessionId: string, query: ArtifactUploadQuery, request: Request) {
    try {
      const auth = await this.sandboxes.authorizeRunner(request, 'events');
      if (!auth.ok) throw uploadError(auth.code);
      const { sandbox } = auth;
      const attached = (db: DbOrTx) =>
        db
          .selectFrom('sessions')
          .select(['project_id', 'status'])
          .where('id', '=', sessionId)
          .where('sandbox_id', '=', sandbox.id);
      const session = await attached(this.db).executeTakeFirst();
      if (session === undefined) throw uploadError('not_found');
      const existing = await this.findUpload(this.db, sessionId, query.requestId);
      if (existing !== undefined) {
        return {
          artifact: toArtifact({ ...existing, project_id: session.project_id }),
          retry: true,
        };
      }
      if (isTerminalSessionStatus(session.status)) throw uploadError('session_closed');
      const length = request.get('Content-Length') ?? '';
      if (!/^\d+$/.test(length)) throw uploadError('size_mismatch');
      const size = Number(length);
      if (size > MAX_ARTIFACT_BYTES) throw uploadError('too_large');
      await this.requireCapacity(this.db, sessionId);

      const id = randomUUID();
      const key = artifactBlobKey(sessionId, id);
      const ref = redactArtifact({ ...query, id, size });
      return await this.cleanup.stagePrefix(key, async () => {
        try {
          await this.blobs.putStream(key, size, verifiedBytes(request, size, ref.sha256));
        } catch (error) {
          if (error instanceof BlobLimitError) throw uploadError('limit_reached');
          if (!(error instanceof HttpException)) {
            // Session deletion can remove the staging file while bytes are still arriving.
            const current = await attached(this.db).executeTakeFirst();
            if (current === undefined) throw uploadError('not_found');
            if (isTerminalSessionStatus(current.status)) throw uploadError('session_closed');
          }
          throw error;
        }
        // Only publication holds a connection and lock. A losing duplicate or
        // closed session leaves the staged blob to its durable cleanup intent.
        return this.db.transaction().execute(async (tx) => {
          const current = await attached(tx).forUpdate().executeTakeFirst();
          if (current === undefined) throw uploadError('not_found');
          const duplicate = await this.findUpload(tx, sessionId, query.requestId);
          if (duplicate !== undefined) {
            return {
              artifact: toArtifact({ ...duplicate, project_id: current.project_id }),
              retry: true,
            };
          }
          if (isTerminalSessionStatus(current.status)) throw uploadError('session_closed');
          await this.requireCapacity(tx, sessionId);
          const row = await tx
            .insertInto('artifacts')
            .values({
              id,
              name: ref.name,
              media_type: ref.mediaType,
              sha256: ref.sha256,
              size,
              request_id: query.requestId,
              session_id: sessionId,
            })
            .returningAll()
            .executeTakeFirstOrThrow();
          await this.cleanup.keepOnCommit(tx, key);
          return { artifact: toArtifact({ ...row, project_id: current.project_id }), retry: false };
        });
      });
    } catch (error) {
      if (error instanceof HttpException) throw error;
      throw uploadError('internal');
    }
  }

  /**
   * Reads a catalog page using the current session read predicate before paging.
   * @param userId - Authenticated caller.
   * @param organizationId - Deployment organization, or null for personal sessions only.
   * @param query - Catalog filters and continuation.
   * @returns Accessible metadata with source labels and the next cursor.
   */
  async catalog(
    userId: string,
    organizationId: string | null,
    query: z.output<typeof ArtifactCatalogQuerySchema>,
  ): Promise<ArtifactCatalogPage> {
    let visible = this.owned(userId, organizationId).where('artifacts.deleted_at', 'is', null);
    if (query.projectId === 'none') visible = visible.where('sessions.project_id', 'is', null);
    else if (query.projectId !== undefined)
      visible = visible.where('sessions.project_id', '=', query.projectId);
    if (query.sessionId !== undefined)
      visible = visible.where('artifacts.session_id', '=', query.sessionId);
    if (query.name !== undefined)
      visible = visible.where(
        sql<boolean>`strpos(lower(artifacts.name), lower(${query.name})) > 0`,
      );
    if (query.mediaType?.endsWith('/*')) {
      visible = visible.where(
        sql<boolean>`starts_with(artifacts.media_type, ${query.mediaType.slice(0, -1)})`,
      );
    } else if (query.mediaType !== undefined) {
      visible = visible.where('artifacts.media_type', '=', query.mediaType);
    }
    if (query.before !== undefined) {
      const [timestamp, id] = query.before.split(',');
      visible = visible.where(
        sql<boolean>`(artifacts.created_at, artifacts.id) < (${timestamp}::timestamptz, ${id}::uuid)`,
      );
    }
    const rows = await visible
      .leftJoin('projects', 'projects.id', 'sessions.project_id')
      .selectAll('artifacts')
      .select([
        'sessions.project_id',
        'projects.name as project_name',
        sql<string>`coalesce(sessions.title, sessions.name)`.as('session_name'),
        sql<string>`to_char(artifacts.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`.as(
          'cursor_timestamp',
        ),
      ])
      .orderBy('artifacts.created_at', 'desc')
      .orderBy('artifacts.id', 'desc')
      .limit(query.limit + 1)
      .execute();
    const page = rows.slice(0, query.limit);
    const last = page.at(-1);
    return {
      artifacts: page.map((row) => ({
        ...toArtifact(row),
        sessionName: row.session_name,
        projectName: row.project_name,
      })),
      nextCursor: rows.length > query.limit && last ? `${last.cursor_timestamp},${last.id}` : null,
    };
  }

  /**
   * Reads a page of artifacts belonging to a user.
   * @param ownerId - Authenticated user.
   * @param query - Scope and pagination.
   * @param currentOrganizationId - Default organization when no filter is provided.
   * @returns Artifacts and whether another page exists.
   */
  async list(
    ownerId: string,
    query: z.output<typeof ArtifactListQuerySchema>,
    currentOrganizationId: string | null = null,
  ): Promise<ArtifactPage> {
    const organization =
      query.projectId === undefined && query.sessionId === undefined
        ? (query.organizationId ?? currentOrganizationId)
        : undefined;
    let owned = this.owned(ownerId, organization);
    if (query.projectId === 'none') owned = owned.where('sessions.project_id', 'is', null);
    else if (query.projectId !== undefined) {
      if (query.sessionId === undefined) {
        const project = await this.db
          .selectFrom('projects')
          .select('id')
          .where('id', '=', query.projectId)
          .where(projectVisibility(ownerId))
          .executeTakeFirst();
        if (project === undefined) throw new NotFoundException('Project not found');
      }
      owned = owned.where('sessions.project_id', '=', query.projectId);
    }
    if (query.sessionId !== undefined) {
      const session = await this.db
        .selectFrom('sessions')
        .select('id')
        .where('id', '=', query.sessionId)
        .where(sessionVisibility(ownerId))
        .executeTakeFirst();
      if (session === undefined) throw new NotFoundException('Session not found');
      owned = owned.where('artifacts.session_id', '=', query.sessionId);
    }
    if (query.before !== undefined) {
      const cursor = owned
        .select(['artifacts.created_at', 'artifacts.id'])
        .where('artifacts.id', '=', query.before);
      owned = owned.where(sql<boolean>`(artifacts.created_at, artifacts.id) < (${cursor})`);
    }
    const rows = await owned
      .where('artifacts.deleted_at', 'is', null)
      .selectAll('artifacts')
      .select('sessions.project_id')
      .orderBy('artifacts.created_at', 'desc')
      .orderBy('artifacts.id', 'desc')
      .limit(query.limit + 1)
      .execute();
    return {
      artifacts: rows.slice(0, query.limit).map(toArtifact),
      hasMore: rows.length > query.limit,
    };
  }

  /**
   * Reads one owned artifact.
   * @param ownerId - Authenticated user.
   * @param id - Artifact id.
   * @returns Metadata or 404.
   */
  async get(ownerId: string, id: string): Promise<Artifact> {
    const row = await this.owned(ownerId)
      .where('artifacts.id', '=', id)
      .where('artifacts.deleted_at', 'is', null)
      .selectAll('artifacts')
      .select('sessions.project_id')
      .executeTakeFirst();
    if (row === undefined) throw new NotFoundException('Artifact not found');
    return toArtifact(row);
  }

  /**
   * Opens the download of one owned artifact.
   * @param ownerId - Authenticated user.
   * @param id - Artifact id.
   * @returns Metadata and its open stream or 404.
   */
  async content(ownerId: string, id: string) {
    const artifact = await this.get(ownerId, id);
    const stream = await this.blobs.open(artifactBlobKey(artifact.sessionId, id));
    if (stream === null) throw new NotFoundException('Artifact content not found');
    return { artifact, stream };
  }

  /**
   * Hides an artifact and queues blob removal, retaining its verified upload metadata.
   * @param ownerId - Authenticated user.
   * @param id - Artifact id.
   */
  async delete(ownerId: string, id: string): Promise<void> {
    await this.db.transaction().execute(async (tx) => {
      const row = await tx
        .updateTable('artifacts')
        .set({ deleted_at: sql<Date>`now()` })
        .where('id', '=', id)
        .where('deleted_at', 'is', null)
        .where(
          'session_id',
          'in',
          tx.selectFrom('sessions').select('id').where(sessionWriteAccess(ownerId)),
        )
        .returning('session_id')
        .executeTakeFirst();
      if (row === undefined) {
        const artifact = await tx
          .selectFrom('artifacts')
          .select('session_id')
          .where('id', '=', id)
          .where('deleted_at', 'is', null)
          .executeTakeFirst();
        if (artifact !== undefined)
          await requireSessionWriteAccess(tx, artifact.session_id, ownerId);
        throw new NotFoundException('Artifact not found');
      }
      await this.cleanup.enqueue(tx, artifactBlobKey(row.session_id, id));
    });
  }

  private findUpload(db: DbOrTx, sessionId: string, requestId: string) {
    return db
      .selectFrom('artifacts')
      .selectAll()
      .where('session_id', '=', sessionId)
      .where('request_id', '=', requestId)
      .executeTakeFirst();
  }

  private async requireCapacity(db: DbOrTx, sessionId: string): Promise<void> {
    const { count } = await db
      .selectFrom('artifacts')
      .select((eb) => eb.fn.countAll<number>().as('count'))
      .where('session_id', '=', sessionId)
      .where('deleted_at', 'is', null)
      .executeTakeFirstOrThrow();
    if (count >= MAX_ARTIFACTS_PER_SESSION) throw uploadError('limit_reached');
  }

  private owned(ownerId: string, organizationId?: string | null) {
    return this.db
      .selectFrom('artifacts')
      .innerJoin('sessions', 'sessions.id', 'artifacts.session_id')
      .where(sessionVisibility(ownerId, organizationId));
  }
}
