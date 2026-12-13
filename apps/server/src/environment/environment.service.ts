import { createHash } from 'node:crypto';
import { Inject, Injectable, NotFoundException, type OnModuleDestroy } from '@nestjs/common';
import { OrganizationPoliciesService } from '../organizations/organization-policies.service.js';
import { mcpPolicyViolations } from '../organizations/policy-checks.js';
import {
  projectMembership,
  projectReferenceMembership,
} from '../organizations/resource-membership.js';
import {
  type EnvironmentVariable,
  type EnvVarEntry,
  ExternalSecretReferenceSchema,
  isTerminalSessionStatus,
  type PutSecretVariable,
  type RunnerEnvironmentErrorCode,
  type RunnerProjectEnvironmentResponse,
  TERMINAL_SESSION_STATUSES,
} from '@app/protocol';
import { sql } from 'kysely';
import type { AuditOrigin, PendingAuditEntry } from '../audit/audit-record.js';
import { AuditService } from '../audit/audit.service.js';
import { EVENT_BUS, type EventBus } from '../bus/event-bus.js';
import { JsonLogger, LOGGER } from '../common/logger.js';
import { secrets } from '../common/secrets.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DATABASE, type Db, type Tx } from '../db/database.js';
import { projectSettingsOf } from '../project-settings/project-settings.service.js';
import type { Actor } from '../sessions/sessions.service.js';
import { SealedValueError, sealValue } from './environment-cipher.js';
import { warnWithoutEnvironmentKey } from './environment-key-notice.js';
import {
  checkEnvironmentLimits,
  environmentLimitProblem,
  type EnvironmentSize,
} from './environment-limits.js';
import {
  effectiveEnvironment,
  type EffectiveVariable,
  organizationSecretScope,
  variableSummaries,
} from './environment-store.js';
import { OrganizationSecretsService } from './organization-secrets.service.js';
import {
  ExternalSecrets,
  EXTERNAL_SECRET_TTL_MS,
  SealedSecretsProvider,
} from './secrets-provider.js';

/** Refusal of the runner's environment route, with its protocol code. */
export class RunnerEnvironmentRefusal extends Error {
  /**
   * Builds the refusal.
   *
   * @param code - The `RunnerEnvironmentError` code.
   * @param variableName - Name of the variable that failed, for auditing.
   * @param message - Safe detail about a policy refusal.
   */
  constructor(
    readonly code: RunnerEnvironmentErrorCode,
    readonly variableName?: string,
    message = RUNNER_REFUSAL_MESSAGES[code],
  ) {
    super(message);
    this.name = 'RunnerEnvironmentRefusal';
  }
}

/** Message of each runner refusal; none quotes a value. */
const RUNNER_REFUSAL_MESSAGES: Readonly<Record<RunnerEnvironmentErrorCode, string>> = {
  unauthorized: 'Missing or invalid runner token',
  token_superseded: 'The runner token belongs to an earlier generation of its sandbox',
  insufficient_scope: 'The runner token lacks the events scope',
  not_found: 'No such session for this runner',
  session_closed: 'The session ended',
  policy_violation: 'Project MCP servers violate policy',
  internal: 'The environment cannot be read now; ask again',
  secret_unavailable: 'An external environment secret is unavailable',
  environment_limit: 'The effective environment exceeds the sandbox limits',
};

/**
 * A project's environment variables: write-only values, sealed at rest.
 *
 * @remarks
 * docs/protocol.md, "Environment". A value reaches this class in a request
 * body and leaves it only sealed (to Postgres) or, opened, to the runner
 * route (`runnerEnvironment`). Every value it stores or serves is
 * registered with the redactor first, so no log line or stored event can
 * carry it; no message, error or log line here names a value. The browser
 * only ever gets names, `set` and `updatedAt` (`EnvironmentVariableSchema`,
 * strict).
 *
 * With several servers, the runner that fetched the values can send its
 * events to another server: serving a project's values publishes
 * `project.environment`, and every server then registers that project's
 * values, read from Postgres.
 */
@Injectable()
export class EnvironmentService implements OnModuleDestroy {
  private readonly logger: JsonLogger;
  private unsubscribe: (() => void) | null = null;

  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(OrganizationPoliciesService) private readonly policies: OrganizationPoliciesService,
    @Inject(EVENT_BUS) private readonly bus: EventBus,
    @Inject(LOGGER) logger: JsonLogger,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(ExternalSecrets) private readonly external: ExternalSecrets,
    @Inject(SealedSecretsProvider) private readonly sealed: SealedSecretsProvider,
    @Inject(OrganizationSecretsService)
    private readonly organizationSecrets: OrganizationSecretsService,
  ) {
    this.logger = logger.child('environment');
  }

  /** Stops following the values other servers serve. */
  onModuleDestroy(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  /**
   * Prepares the stored values at server start.
   *
   * @remarks
   * Values sealed with a former key (`ORCH_ENVIRONMENT_PREVIOUS_KEYS`) are
   * sealed again with the current one, so the former key can be dropped
   * after this start. Then the values of every project with a session that
   * has not ended are registered with the redactor: their runners may send
   * events quoting them. A value no key opens is reported (by count) and
   * left as it is: re-entering it replaces it. A server without
   * `ORCH_ENVIRONMENT_KEY` says so first, with where the key goes.
   */
  async start(): Promise<void> {
    warnWithoutEnvironmentKey(this.config.environmentKeys, this.logger);
    this.unsubscribe = this.bus.subscribe('project.environment', ({ projectId }) => {
      void this.registerProject(projectId);
    });
    await this.reseal();
    await this.resealRedactions();
    const projects = await this.db
      .selectFrom('sessions')
      .select('project_id')
      .distinct()
      .where('project_id', 'is not', null)
      .where('status', 'not in', TERMINAL_SESSION_STATUSES)
      .$narrowType<{ project_id: string }>()
      .execute();
    for (const { project_id } of projects) await this.registerProject(project_id);
  }

  /**
   * Lists a project's variables: names, whether set, last change. No value.
   *
   * @param actor - Owner.
   * @param projectId - Project id.
   * @returns The variables, by name.
   * @throws NotFoundException when the project is not the actor's.
   */
  async list(actor: Actor, projectId: string): Promise<EnvironmentVariable[]> {
    await this.ownedProject(this.db, actor, projectId, false);
    return this.listIn(this.db, projectId);
  }

  /**
   * Lists organization variables inherited by a project.
   *
   * @param actor - Member of the project's organization.
   * @param projectId - Project UUID.
   * @returns Shared variables, including those shadowed by a local definition.
   */
  async inherited(actor: Actor, projectId: string): Promise<EnvironmentVariable[]> {
    const project = await this.ownedProject(this.db, actor, projectId, false);
    return this.organizationSecrets.listForOrganization(project.organization_id);
  }

  /**
   * Creates a variable or replaces its value.
   *
   * @param actor - Owner.
   * @param projectId - Project id.
   * @param name - Valid variable name (`EnvVarNameSchema`).
   * @param input - Write-only value or external reference.
   * @returns The variable (no value), and whether it was created.
   * @throws NotFoundException when the project is not the actor's.
   * @throws HttpException 409 `EnvironmentApiError` past the limits, or a
   *   409 when the server has no key to seal a non-empty value.
   */
  async put(
    actor: Actor,
    projectId: string,
    name: string,
    input: PutSecretVariable,
  ): Promise<{ variable: EnvironmentVariable; created: boolean }> {
    return this.db.transaction().execute(async (tx) => {
      await this.ownedProject(tx, actor, projectId, true);
      const existing = await this.sizes(tx, projectId);
      const value = 'value' in input ? input.value : '';
      checkEnvironmentLimits(existing, [{ name, length: value.length }]);
      const created = !existing.some((variable) => variable.name === name);
      await this.write(
        tx,
        projectId,
        [{ name, value }],
        'reference' in input ? input.reference : null,
      );
      const variable = (await this.listIn(tx, projectId)).find((entry) => entry.name === name);
      if (variable === undefined) throw new Error('Variable missing after write');
      return { variable, created };
    });
  }

  /**
   * Creates or replaces several variables, all or none ("Paste .env").
   *
   * @param actor - Owner.
   * @param projectId - Project id.
   * @param variables - Valid entries with unique names (`ImportEnvironmentRequestSchema`).
   * @returns Every variable of the project after the import.
   * @throws NotFoundException when the project is not the actor's.
   * @throws HttpException 409 `EnvironmentApiError` when the result would pass
   *   the limits (nothing is written), or a 409 without a key.
   */
  async import(
    actor: Actor,
    projectId: string,
    variables: readonly EnvVarEntry[],
  ): Promise<EnvironmentVariable[]> {
    return this.db.transaction().execute(async (tx) => {
      await this.ownedProject(tx, actor, projectId, true);
      checkEnvironmentLimits(
        await this.sizes(tx, projectId),
        variables.map((variable) => ({ name: variable.name, length: variable.value.length })),
      );
      await this.write(tx, projectId, variables);
      return this.listIn(tx, projectId);
    });
  }

  /**
   * Deletes a variable.
   *
   * @param actor - Owner.
   * @param projectId - Project id.
   * @param name - Variable name.
   * @throws NotFoundException when the project is not the actor's or has no such variable.
   */
  async remove(actor: Actor, projectId: string, name: string): Promise<void> {
    await this.db.transaction().execute(async (tx) => {
      await this.ownedProject(tx, actor, projectId, true);
      const deleted = await tx
        .deleteFrom('project_environment')
        .where('project_id', '=', projectId)
        .where('name', '=', name)
        .executeTakeFirst();
      if (deleted.numDeletedRows === 0n) throw new NotFoundException('Variable not found');
    });
  }

  /**
   * Resolves the session's effective environment for its authenticated runner.
   *
   * @param sandboxId - Sandbox of the authenticated runner.
   * @param sessionId - Session the runner asks for.
   * @param includeMcp - Whether the runner accepts project MCP declarations.
   * @param origin - Request origin for the audit event.
   * @returns The variables, by name, and any requested MCP declarations.
   * @throws RunnerEnvironmentRefusal when the runner cannot receive the environment.
   */
  async runnerEnvironment(
    sandboxId: string,
    sessionId: string,
    includeMcp: boolean,
    origin: AuditOrigin,
  ): Promise<Omit<RunnerProjectEnvironmentResponse, 'requestId'>> {
    const accessible = this.db
      .selectFrom('sessions')
      .where('sessions.id', '=', sessionId)
      .where('sessions.sandbox_id', '=', sandboxId)
      .where((eb) =>
        projectReferenceMembership(eb.ref('sessions.owner_id'), eb.ref('sessions.project_id')),
      );
    const requireAccess = async (): Promise<void> => {
      if ((await accessible.select('sessions.id').executeTakeFirst()) === undefined)
        throw new RunnerEnvironmentRefusal('not_found');
    };
    const session = await accessible
      .leftJoin('projects', 'projects.id', 'sessions.project_id')
      .select(['sessions.project_id', 'sessions.status', 'projects.organization_id'])
      .$if(includeMcp, (query) => query.select('projects.settings'))
      .executeTakeFirst();
    if (session === undefined) throw new RunnerEnvironmentRefusal('not_found');
    if (isTerminalSessionStatus(session.status))
      throw new RunnerEnvironmentRefusal('session_closed');
    if (session.project_id === null || session.organization_id === null) return { variables: [] };

    const organizationId = session.organization_id;
    const projectId = session.project_id;
    const mcpServers =
      session.settings == null
        ? undefined
        : projectSettingsOf({ settings: session.settings }).mcpServers;
    const requestedMcp = mcpServers === undefined ? {} : { mcpServers };
    const entry: PendingAuditEntry = {
      action: 'environment.delivered',
      actor: { kind: 'runner', sandboxId, sessionId },
      target: { kind: 'sandbox', id: sandboxId },
      origin,
      organizationId,
      projectId,
    };
    try {
      if (mcpServers !== undefined && mcpServers.length > 0) {
        const layers = await this.policies.layers(this.db, organizationId);
        const violations = mcpPolicyViolations(layers, mcpServers);
        if (violations.length > 0) {
          throw new RunnerEnvironmentRefusal(
            'policy_violation',
            undefined,
            violations.map(({ message }) => message).join(' '),
          );
        }
      }
      const rows = await effectiveEnvironment(this.db, projectId);
      if (rows.length === 0) {
        await requireAccess();
        return { variables: [], ...requestedMcp };
      }
      if (
        environmentLimitProblem(
          [],
          rows.map((row) => ({ name: row.name, length: row.value_length })),
        ) !== null
      ) {
        throw new RunnerEnvironmentRefusal('environment_limit');
      }
      const signal = AbortSignal.timeout(10_000);
      const variables = await Promise.all(
        rows.map((row) => this.resolveVariable(row, organizationId, signal)),
      );
      if (
        environmentLimitProblem(
          [],
          variables.map(({ name, value }) => ({ name, length: value.length })),
        ) !== null
      ) {
        throw new RunnerEnvironmentRefusal('environment_limit');
      }
      const snapshots = rows.flatMap((row) => {
        if (row.value_encrypted === null || row.key_id === null) return [];
        return [
          {
            sandbox_id: sandboxId,
            project_id: projectId,
            name: row.name,
            fingerprint: createHash('sha256').update(row.value_encrypted).digest('hex'),
            value_encrypted: row.value_encrypted,
            key_id: row.key_id,
            seal_scope: row.inherited ? row.scope : null,
          },
        ];
      });
      if (snapshots.length > 0) {
        await this.db
          .insertInto('sandbox_environment_redactions')
          .values(snapshots)
          .onConflict((conflict) => conflict.doNothing())
          .execute();
      }
      await this.audit.recordIn(this.db, {
        ...entry,
        outcome: 'success',
        metadata: {
          names: variables.map(({ name }) => name),
          inheritedNames: rows.filter(({ inherited }) => inherited).map(({ name }) => name),
        },
      });
      if (rows.some(({ reference }) => reference === null)) {
        this.bus.publish('project.environment', { projectId });
      }
      await requireAccess();
      return { variables, ...requestedMcp };
    } catch (error) {
      if (error instanceof RunnerEnvironmentRefusal) {
        await this.audit.record({
          ...entry,
          action: 'environment.delivery_failed',
          outcome: 'failure',
          metadata: {
            reason: error.code,
            ...(error.variableName === undefined ? {} : { name: error.variableName }),
          },
        });
      }
      throw error;
    }
  }

  private async resolveVariable(
    row: EffectiveVariable,
    organizationId: string,
    signal: AbortSignal,
  ): Promise<EnvVarEntry> {
    if (row.reference !== null) {
      try {
        const reference = ExternalSecretReferenceSchema.parse(row.reference);
        const value = await this.external.get({ ...reference, organizationId }, signal);
        secrets.addExpiring(value, new Date(Date.now() + EXTERNAL_SECRET_TTL_MS), 0);
        return { name: row.name, value };
      } catch {
        // Provider errors can contain credentials, paths or secret material.
        throw new RunnerEnvironmentRefusal('secret_unavailable', row.name);
      }
    }
    try {
      const value = this.sealed.get(row);
      secrets.add(value);
      return { name: row.name, value };
    } catch (error) {
      if (!(error instanceof SealedValueError)) throw error;
      this.logger.warn('an environment value cannot be opened', {
        scope: row.scope,
        name: row.name,
        keyId: row.key_id,
        reason: error.message,
      });
      throw new RunnerEnvironmentRefusal('internal', row.name);
    }
  }

  /**
   * Registers the sealed environment versions the sandbox received before its events are stored.
   * Continues with the values this replica can open when a snapshot is unreadable.
   * @param sandboxId - Sandbox that sent the events.
   * @throws Error if the database read fails.
   */
  async registerSandboxValues(sandboxId: string): Promise<void> {
    const rows = await this.db
      .selectFrom('sandbox_environment_redactions')
      .select(['project_id', 'name', 'value_encrypted', 'key_id', 'seal_scope'])
      .where('sandbox_id', '=', sandboxId)
      .execute();
    let unreadable = 0;
    for (const row of rows) {
      try {
        secrets.add(this.sealed.get({ ...row, scope: row.seal_scope ?? row.project_id }));
      } catch (error) {
        if (!(error instanceof SealedValueError)) throw error;
        unreadable++;
      }
    }
    if (unreadable > 0) {
      this.logger.warn('sandbox environment redactions could not be opened', {
        sandboxId,
        count: unreadable,
      });
    }
  }

  private async resealRedactions(): Promise<void> {
    const current = this.config.environmentKeys.current;
    if (current === null) return;
    const rows = await this.db
      .selectFrom('sandbox_environment_redactions')
      .selectAll()
      .where('key_id', '!=', current.id)
      .execute();
    let unreadable = 0;
    for (const row of rows) {
      try {
        const scope = row.seal_scope ?? row.project_id;
        const value = this.sealed.get({ ...row, scope });
        const sealed = sealValue(current, scope, row.name, value);
        await this.db
          .updateTable('sandbox_environment_redactions')
          .set({ value_encrypted: sealed.sealed, key_id: sealed.keyId })
          .where('sandbox_id', '=', row.sandbox_id)
          .where('project_id', '=', row.project_id)
          .where('name', '=', row.name)
          .where('fingerprint', '=', row.fingerprint)
          .where('key_id', '=', row.key_id)
          .execute();
      } catch (error) {
        if (!(error instanceof SealedValueError)) throw error;
        unreadable++;
      }
    }
    if (unreadable > 0)
      this.logger.warn('sandbox environment redactions could not be opened', { count: unreadable });
  }

  /**
   * Registers sealed values for redaction when a runner starts on another server.
   *
   * @param projectId - Project whose effective variables were served.
   */
  private async registerProject(projectId: string): Promise<void> {
    try {
      const rows = await effectiveEnvironment(this.db, projectId);
      for (const row of rows) {
        if (row.reference !== null) continue;
        try {
          secrets.add(this.sealed.get(row));
        } catch (error) {
          if (!(error instanceof SealedValueError)) throw error;
          this.logger.warn('an environment value cannot be opened', {
            scope: row.scope,
            name: row.name,
            keyId: row.key_id,
          });
        }
      }
    } catch (error) {
      this.logger.warn('could not register the environment values of a project', {
        projectId,
        error: String(error),
      });
    }
  }

  /** Rotates ciphertext in both stores with a compare-and-swap on the old envelope. */
  private async reseal(): Promise<void> {
    const current = this.config.environmentKeys.current;
    if (current === null) return;
    const columns = ['name', 'value_encrypted', 'key_id'] as const;
    const rows = await this.db
      .selectFrom('project_environment')
      .select([...columns, 'project_id as id', sql<boolean>`false`.as('inherited')])
      .where('key_id', '!=', current.id)
      .unionAll(
        this.db
          .selectFrom('organization_secrets')
          .select([...columns, 'organization_id as id', sql<boolean>`true`.as('inherited')])
          .where('key_id', '!=', current.id),
      )
      .execute();
    let resealed = 0;
    let unreadable = 0;
    for (const row of rows) {
      const scope = row.inherited ? organizationSecretScope(row.id) : row.id;
      let value: string;
      try {
        value = this.sealed.get({ ...row, scope });
      } catch (error) {
        if (!(error instanceof SealedValueError)) throw error;
        unreadable++;
        continue;
      }
      const { value_encrypted, key_id } = this.sealed.seal(scope, row.name, value);
      const result = await (row.inherited
        ? this.db
            .updateTable('organization_secrets')
            .set({ value_encrypted, key_id })
            .where('organization_id', '=', row.id)
            .where('name', '=', row.name)
            .where('value_encrypted', '=', row.value_encrypted)
            .executeTakeFirst()
        : this.db
            .updateTable('project_environment')
            .set({ value_encrypted, key_id })
            .where('project_id', '=', row.id)
            .where('name', '=', row.name)
            .where('key_id', '=', row.key_id)
            .where('value_encrypted', '=', row.value_encrypted)
            .executeTakeFirst());
      resealed += Number(result.numUpdatedRows);
    }
    if (resealed > 0) {
      this.logger.info('environment values sealed again with the current key', { count: resealed });
    }
    if (unreadable > 0) {
      this.logger.warn(
        'environment values were sealed with a key this server does not have; re-enter them',
        { count: unreadable },
      );
    }
  }

  private async write(
    tx: Tx,
    projectId: string,
    variables: readonly EnvVarEntry[],
    reference: unknown = null,
  ): Promise<void> {
    const sealedVariables = variables.map(({ name, value }) => ({
      name,
      value,
      sealed: this.sealed.seal(projectId, name, value),
    }));
    for (const { name, value, sealed } of sealedVariables) {
      secrets.add(value);
      const columns = {
        ...sealed,
        reference: reference === null ? null : JSON.stringify(reference),
        updated_at: sql<Date>`now()`,
      };
      await tx
        .insertInto('project_environment')
        .values({ project_id: projectId, name, ...columns })
        .onConflict((conflict) => conflict.columns(['project_id', 'name']).doUpdateSet(columns))
        .execute();
    }
  }

  private async sizes(tx: Tx, projectId: string): Promise<EnvironmentSize[]> {
    const rows = await tx
      .selectFrom('project_environment')
      .select(['name', 'value_length'])
      .where('project_id', '=', projectId)
      .execute();
    return rows.map((row) => ({ name: row.name, length: row.value_length }));
  }

  private async listIn(db: Db | Tx, projectId: string): Promise<EnvironmentVariable[]> {
    const rows = await db
      .selectFrom('project_environment')
      .select(['name', 'value_length', 'updated_at', 'reference'])
      .where('project_id', '=', projectId)
      .orderBy(sql`name collate "C"`)
      .execute();
    return variableSummaries(rows);
  }

  /**
   * Checks that a project is the actor's, locking it for a change: one
   * change at a time per project, so the limits hold.
   *
   * @param db - Connection or transaction.
   * @param actor - Owner.
   * @param projectId - Project id.
   * @param lock - Whether to lock the row (`for update`).
   * @returns The project's organization.
   * @throws NotFoundException when absent or owned by someone else.
   */
  private async ownedProject(db: Db | Tx, actor: Actor, projectId: string, lock: boolean) {
    let query = db
      .selectFrom('projects')
      .select('organization_id')
      .where('id', '=', projectId)
      .where(projectMembership(actor.id));
    if (lock) query = query.forUpdate();
    const project = await query.executeTakeFirst();
    if (project === undefined) throw new NotFoundException('Project not found');
    return project;
  }
}
