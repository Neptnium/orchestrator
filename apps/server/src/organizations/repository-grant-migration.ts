import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import {
  exactGrantPattern,
  migrationGrantPatterns,
  type SourceControlRepository,
} from '@app/protocol';
import { JsonLogger, LOGGER } from '../common/logger.js';
import { DATABASE, type Db, type Tx } from '../db/database.js';
import { GitHostError } from '../git-host/git-host-provider.js';
import { rankRecords, SourceControlRegistry } from '../source-control/source-control-registry.js';
import { grantableConnection, lockGrantScope } from './repository-grant-store.js';
import { lockConnection } from './repository-grants.service.js';

interface MigrationCandidate {
  id: string;
  identity: string;
  stored: SourceControlRepository;
}

/** Preserves exact repository access for the projects that existed at migration time. */
@Injectable()
export class RepositoryGrantMigration {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(SourceControlRegistry) private readonly registry: SourceControlRegistry,
    @Inject(LOGGER) private readonly logger: JsonLogger,
  ) {}

  /** Seeds exact URL grants from Postgres and configuration before serving requests. */
  async seed(): Promise<void> {
    const projects = await this.db
      .selectFrom('repository_grant_migration')
      .select('project_id')
      .where('candidates', 'is', null)
      .orderBy('project_id')
      .execute();
    if (projects.length === 0) return;
    const records = await this.registry.connections();
    for (const { project_id } of projects) {
      await this.db.transaction().execute(async (tx) => {
        const row = await tx
          .selectFrom('repository_grant_migration as migration')
          .innerJoin('projects', 'projects.id', 'migration.project_id')
          .select(['migration.candidates', 'projects.repo_url', 'projects.organization_id'])
          .where('project_id', '=', project_id)
          .forUpdate('migration')
          .executeTakeFirst();
        if (row === undefined || row.candidates !== null) return;
        const candidates = rankRecords(row.repo_url, records).flatMap(({ record, repository }) => {
          const { identity } = grantableConnection(record);
          return identity === null ? [] : [{ id: record.id, identity, stored: repository }];
        });
        // Use the same connection/organization locks as normal grant creation.
        for (const candidate of [...candidates].sort((a, b) => a.id.localeCompare(b.id))) {
          await lockConnection(tx, candidate.id);
          await lockGrantScope(tx, row.organization_id, candidate.id);
          const live = await this.registry.connection(candidate.id, tx);
          if (live !== null && grantableConnection(live).identity === candidate.identity) {
            await seedPatterns(
              tx,
              row.organization_id,
              candidate,
              migrationGrantPatterns(candidate.stored, null),
            );
          }
        }
        await this.save(tx, project_id, candidates);
      });
    }
  }

  /**
   * Resolves pending provider aliases after the server starts listening.
   *
   * @param signal - Aborts provider calls during server shutdown.
   * @throws The signal’s abort reason when the server shuts down.
   */
  async resolvePending(signal: AbortSignal): Promise<void> {
    const projects = await this.db
      .selectFrom('repository_grant_migration as migration')
      .innerJoin('projects', 'projects.id', 'migration.project_id')
      .select(['migration.project_id', 'migration.candidates', 'projects.organization_id'])
      .where('migration.candidates', 'is not', null)
      .orderBy('migration.project_id')
      .execute();
    for (const current of projects) {
      const { project_id } = current;
      for (const candidate of current.candidates ?? []) {
        signal.throwIfAborted();
        const live = await this.registry.connection(candidate.id);
        let canonical: SourceControlRepository | null = null;
        if (live !== null && grantableConnection(live).identity === candidate.identity) {
          try {
            const provider = await this.registry.provider(live);
            canonical = await provider.repositories.getRepository(candidate.stored, {
              signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
            });
          } catch (error) {
            signal.throwIfAborted();
            if (!(error instanceof GitHostError) || !error.notInstalled) {
              this.logger.warn('repository grant backfill will retry canonical lookup', {
                connectionId: candidate.id,
                projectId: project_id,
                reason: error instanceof Error ? error.message : 'Unknown provider error',
              });
              continue;
            }
            // A definitive refusal preserves the URL grant and allows ranked fallbacks.
          }
        }
        signal.throwIfAborted();
        await this.db.transaction().execute(async (tx) => {
          const row = await tx
            .selectFrom('repository_grant_migration')
            .select('candidates')
            .where('project_id', '=', project_id)
            .forUpdate()
            .executeTakeFirst();
          if (row?.candidates == null || !row.candidates.some(({ id }) => id === candidate.id))
            return;
          await lockConnection(tx, candidate.id);
          await lockGrantScope(tx, current.organization_id, candidate.id);
          const record = await this.registry.connection(candidate.id, tx);
          const stored = await tx
            .selectFrom('repository_grants')
            .select('id')
            .where('organization_id', '=', current.organization_id)
            .where('connection_id', '=', candidate.id)
            .where('connection_identity', '=', candidate.identity)
            .where('pattern', '=', exactGrantPattern(candidate.stored))
            .executeTakeFirst();
          if (
            canonical !== null &&
            stored !== undefined &&
            record !== null &&
            grantableConnection(record).identity === candidate.identity
          ) {
            await seedPatterns(
              tx,
              current.organization_id,
              candidate,
              migrationGrantPatterns(candidate.stored, canonical).slice(1),
            );
            await tx
              .updateTable('git_credential_issuances')
              .set({ canonical_repository: exactGrantPattern(canonical) })
              .where('project_id', '=', project_id)
              .where('connection_id', '=', candidate.id)
              .where('organization_id', '=', current.organization_id)
              .where('canonical_repository', 'is', null)
              .where(sql<string>`lower(repository)`, '=', exactGrantPattern(candidate.stored))
              .execute();
          }
          await this.save(
            tx,
            project_id,
            row.candidates.filter(({ id }) => id !== candidate.id),
          );
        });
      }
    }
  }

  private async save(tx: Tx, projectId: string, candidates: MigrationCandidate[]): Promise<void> {
    if (candidates.length === 0) {
      await tx
        .deleteFrom('repository_grant_migration')
        .where('project_id', '=', projectId)
        .execute();
    } else {
      await tx
        .updateTable('repository_grant_migration')
        .set({ candidates: JSON.stringify(candidates) })
        .where('project_id', '=', projectId)
        .execute();
    }
  }
}

async function seedPatterns(
  tx: Tx,
  organizationId: string,
  candidate: MigrationCandidate,
  patterns: string[],
): Promise<void> {
  if (patterns.length === 0) return;
  await tx
    .insertInto('repository_grants')
    .values(
      patterns.map((pattern) => ({
        id: randomUUID(),
        organization_id: organizationId,
        connection_id: candidate.id,
        connection_identity: candidate.identity,
        pattern,
        created_by: null,
      })),
    )
    .onConflict((conflict) =>
      conflict.columns(['organization_id', 'connection_id', 'pattern']).doNothing(),
    )
    .execute();
}
