import { createHash } from 'node:crypto';
import { Inject, Injectable, NotFoundException, type OnModuleDestroy } from '@nestjs/common';
import { OrganizationPoliciesService } from '../organizations/organization-policies.service.js';
import { mcpPolicyViolations } from '../organizations/policy-checks.js';
import { projectMembership } from '../organizations/resource-membership.js';
import {
  ENVIRONMENT_ERROR_HTTP_STATUS,
  type EnvironmentApiError,
  type EnvironmentVariable,
  EnvironmentVariableListSchema,
  type EnvVarEntry,
  isTerminalSessionStatus,
  MAX_ENV_TOTAL_LENGTH,
  MAX_ENV_VARIABLES,
  type RunnerEnvironmentErrorCode,
  type RunnerProjectEnvironmentResponse,
  TERMINAL_SESSION_STATUSES,
} from '@app/protocol';
import { sql } from 'kysely';
import { EVENT_BUS, type EventBus } from '../bus/event-bus.js';
import { apiError } from '../common/api-error.js';
import { JsonLogger, LOGGER } from '../common/logger.js';
import { secrets } from '../common/secrets.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DATABASE, type Db, type Tx } from '../db/database.js';
import { projectSettingsOf } from '../project-settings/project-settings.service.js';
import type { Actor } from '../sessions/sessions.service.js';
import {
  ENVIRONMENT_KEY_VARIABLE,
  type EnvironmentKey,
  openValue,
  SealedValueError,
  sealValue,
} from './environment-cipher.js';
import { warnWithoutEnvironmentKey } from './environment-key-notice.js';

/** A variable's name and the length of its value, which is all the limits need. */
export interface EnvironmentSize {
  /** Variable name. */
  name: string;
  /** Length of its value, in UTF-16 code units (0 when not set). */
  length: number;
}

/**
 * Checks the limits of a project's environment after a change.
 *
 * @remarks
 * The change replaces the variables it names and adds the others; the
 * result may hold at most `MAX_ENV_VARIABLES` variables and
 * `MAX_ENV_TOTAL_LENGTH` characters of names and values
 * (`environmentLength`).
 *
 * @param existing - The project's variables now.
 * @param changes - The variables written.
 * @returns Why the change is refused (never quoting a value), or null.
 */
export function environmentLimitProblem(
  existing: readonly EnvironmentSize[],
  changes: readonly EnvironmentSize[],
): string | null {
  const result = new Map(existing.map((variable) => [variable.name, variable.length]));
  for (const change of changes) result.set(change.name, change.length);
  if (result.size > MAX_ENV_VARIABLES) {
    return `A project holds at most ${String(MAX_ENV_VARIABLES)} variables`;
  }
  let total = 0;
  for (const [name, length] of result) total += name.length + length;
  if (total > MAX_ENV_TOTAL_LENGTH) {
    return `The names and values of a project may add up to ${String(MAX_ENV_TOTAL_LENGTH)} characters`;
  }
  return null;
}

/** Refusal of the runner's environment route, with its protocol code. */
export class RunnerEnvironmentRefusal extends Error {
  /**
   * Builds the refusal.
   *
   * @param code - The `RunnerEnvironmentError` code.
   * @param message - Safe detail about the refusal.
   */
  constructor(
    readonly code: RunnerEnvironmentErrorCode,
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
};

/** A stored row as the service reads it to open its value. */
interface SealedRow {
  project_id: string;
  name: string;
  value_encrypted: Buffer | null;
  key_id: string | null;
}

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
    const rows = await this.db
      .selectFrom('project_environment')
      .select(['project_id', 'name', 'value_encrypted', 'key_id'])
      .where('value_length', '>', 0)
      .where('project_id', 'in', (eb) =>
        eb
          .selectFrom('sessions')
          .select('project_id')
          .where('project_id', 'is not', null)
          .where('status', 'not in', TERMINAL_SESSION_STATUSES)
          .$narrowType<{ project_id: string }>(),
      )
      .execute();
    let unreadable = 0;
    for (const row of rows) {
      try {
        secrets.add(this.open(row));
      } catch (error) {
        if (!(error instanceof SealedValueError)) throw error;
        unreadable++;
      }
    }
    if (unreadable > 0) {
      this.logger.warn('environment values of live sessions cannot be opened with the keys', {
        count: unreadable,
      });
    }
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
   * Creates a variable or replaces its value.
   *
   * @param actor - Owner.
   * @param projectId - Project id.
   * @param name - Valid variable name (`EnvVarNameSchema`).
   * @param value - The value (`EnvValueSchema`); empty: not set.
   * @returns The variable (no value), and whether it was created.
   * @throws NotFoundException when the project is not the actor's.
   * @throws HttpException 409 `EnvironmentApiError` past the limits, or a
   *   409 when the server has no key to seal a non-empty value.
   */
  async put(
    actor: Actor,
    projectId: string,
    name: string,
    value: string,
  ): Promise<{ variable: EnvironmentVariable; created: boolean }> {
    return this.db.transaction().execute(async (tx) => {
      await this.ownedProject(tx, actor, projectId, true);
      const existing = await this.sizes(tx, projectId);
      this.checkLimits(existing, [{ name, length: value.length }]);
      const created = !existing.some((variable) => variable.name === name);
      await this.write(tx, projectId, [{ name, value }]);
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
      this.checkLimits(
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
   * The set variables of a session's project, with their values, for the
   * session's runner.
   *
   * @remarks
   * Every value is registered with the redactor before it is returned. A
   * session without project gets none.
   *
   * @param sandboxId - Sandbox of the authenticated runner.
   * @param sessionId - Session the runner asks for.
   * @param includeMcp - Whether the runner accepts project MCP declarations.
   * @returns The variables, by name, and requested declarations. Every `value` is a secret.
   * @throws RunnerEnvironmentRefusal `not_found` (not this sandbox's
   *   session), `session_closed` (ended), `policy_violation` (MCP declaration
   *   refused), `internal` (a value no key opens).
   */
  async runnerEnvironment(
    sandboxId: string,
    sessionId: string,
    includeMcp: boolean,
  ): Promise<Omit<RunnerProjectEnvironmentResponse, 'requestId'>> {
    const session = await this.db
      .selectFrom('sessions')
      .select(['sessions.project_id', 'sessions.status'])
      .$if(includeMcp, (query) =>
        query
          .leftJoin('projects', 'projects.id', 'sessions.project_id')
          .select(['projects.settings', 'projects.organization_id']),
      )
      .where('sessions.id', '=', sessionId)
      .where('sessions.sandbox_id', '=', sandboxId)
      .executeTakeFirst();
    if (session === undefined) throw new RunnerEnvironmentRefusal('not_found');
    if (isTerminalSessionStatus(session.status)) {
      throw new RunnerEnvironmentRefusal('session_closed');
    }
    if (session.project_id === null) return { variables: [] };
    const mcpServers =
      session.settings == null
        ? undefined
        : projectSettingsOf({ settings: session.settings }).mcpServers;
    if (mcpServers !== undefined && mcpServers.length > 0) {
      const layers = await this.policies.layers(this.db, session.organization_id ?? null);
      const violations = mcpPolicyViolations(layers, mcpServers);
      if (violations.length > 0) {
        throw new RunnerEnvironmentRefusal(
          'policy_violation',
          violations.map(({ message }) => message).join(' '),
        );
      }
    }
    const rows = await this.db
      .selectFrom('project_environment')
      .select(['project_id', 'name', 'value_encrypted', 'key_id'])
      .where('project_id', '=', session.project_id)
      .where('value_length', '>', 0)
      .where('value_encrypted', 'is not', null)
      .where('key_id', 'is not', null)
      .$narrowType<{ value_encrypted: Buffer; key_id: string }>()
      .orderBy(sql`name collate "C"`)
      .execute();
    const variables: EnvVarEntry[] = [];
    for (const row of rows) {
      let value: string;
      try {
        value = this.open(row);
      } catch (error) {
        if (!(error instanceof SealedValueError)) throw error;
        this.logger.warn('an environment value cannot be opened', {
          projectId: row.project_id,
          name: row.name,
          keyId: row.key_id,
          reason: error.message,
        });
        throw new RunnerEnvironmentRefusal('internal');
      }
      secrets.add(value);
      variables.push({ name: row.name, value });
    }
    if (variables.length > 0) {
      await this.db
        .insertInto('sandbox_environment_redactions')
        .values(
          rows.map((row) => ({
            ...row,
            sandbox_id: sandboxId,
            fingerprint: createHash('sha256').update(row.value_encrypted).digest('hex'),
          })),
        )
        .onConflict((conflict) => conflict.doNothing())
        .execute();
      this.bus.publish('project.environment', { projectId: session.project_id });
    }
    return {
      variables,
      ...(mcpServers === undefined ? {} : { mcpServers }),
    };
  }

  /**
   * Registers the environment versions the sandbox actually received, before its events are stored.
   * Continues with the values this replica can open when a snapshot is unreadable.
   * @param sandboxId - Sandbox that sent the events.
   * @throws Error if the database read fails.
   */
  async registerSandboxValues(sandboxId: string): Promise<void> {
    const rows = await this.db
      .selectFrom('sandbox_environment_redactions')
      .select(['project_id', 'name', 'value_encrypted', 'key_id'])
      .where('sandbox_id', '=', sandboxId)
      .execute();
    let unreadable = 0;
    for (const row of rows) {
      try {
        secrets.add(this.open(row));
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
        const sealed = sealValue(current, row.project_id, row.name, this.open(row));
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
   * Registers a project's values with the redactor, after another server
   * served them to a runner. A value no key opens is skipped (and logged).
   *
   * @param projectId - The project.
   */
  private async registerProject(projectId: string): Promise<void> {
    try {
      const rows = await this.db
        .selectFrom('project_environment')
        .select(['project_id', 'name', 'value_encrypted', 'key_id'])
        .where('project_id', '=', projectId)
        .where('value_length', '>', 0)
        .execute();
      for (const row of rows) {
        try {
          secrets.add(this.open(row));
        } catch (error) {
          if (!(error instanceof SealedValueError)) throw error;
          this.logger.warn('an environment value cannot be opened', {
            projectId: row.project_id,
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

  /** Seals again, with the current key, every value sealed with a former key. */
  private async reseal(): Promise<void> {
    const current = this.config.environmentKeys.current;
    if (current === null) return;
    const rows = await this.db
      .selectFrom('project_environment')
      .select(['project_id', 'name', 'value_encrypted', 'key_id'])
      .where('key_id', 'is not', null)
      .where('key_id', '!=', current.id)
      .execute();
    let resealed = 0;
    let unreadable = 0;
    for (const row of rows) {
      let value: string;
      try {
        value = this.open(row);
      } catch (error) {
        if (!(error instanceof SealedValueError)) throw error;
        unreadable++;
        continue;
      }
      const sealed = sealValue(current, row.project_id, row.name, value);
      // Only if nobody replaced the value meanwhile.
      await this.db
        .updateTable('project_environment')
        .set({ value_encrypted: sealed.sealed, key_id: sealed.keyId })
        .where('project_id', '=', row.project_id)
        .where('name', '=', row.name)
        .where('key_id', '=', row.key_id)
        .where('value_encrypted', '=', row.value_encrypted)
        .execute();
      resealed++;
    }
    if (resealed > 0) {
      this.logger.info('environment values sealed again with the current key', {
        count: resealed,
      });
    }
    if (unreadable > 0) {
      this.logger.warn(
        'environment values were sealed with a key this server does not have; re-enter them',
        { count: unreadable },
      );
    }
  }

  /**
   * Opens a stored value.
   *
   * @param row - The row.
   * @returns The value.
   * @throws SealedValueError when no key opens it.
   */
  private open(row: SealedRow): string {
    if (row.value_encrypted === null || row.key_id === null) return '';
    return openValue(this.config.environmentKeys, row.project_id, row.name, {
      sealed: row.value_encrypted,
      keyId: row.key_id,
    });
  }

  /**
   * Seals and writes variables (insert or replace).
   *
   * @param tx - The transaction, which holds the project's lock.
   * @param projectId - Project id.
   * @param variables - Names and values.
   * @throws HttpException 409 `EnvironmentApiError` (`encryption_key_missing`)
   *   when a non-empty value comes and the server has no key.
   */
  private async write(tx: Tx, projectId: string, variables: readonly EnvVarEntry[]): Promise<void> {
    const key = this.config.environmentKeys.current;
    if (key === null && variables.some((variable) => variable.value !== '')) {
      const body: Pick<EnvironmentApiError, 'code'> = { code: 'encryption_key_missing' };
      throw apiError(
        ENVIRONMENT_ERROR_HTTP_STATUS,
        `Environment values cannot be stored: the server has no ${ENVIRONMENT_KEY_VARIABLE}`,
        body,
      );
    }
    for (const variable of variables) {
      // Ownership, limits and key availability have been checked for the whole write.
      secrets.add(variable.value);
      const sealed =
        variable.value === ''
          ? null
          : sealValue(key as EnvironmentKey, projectId, variable.name, variable.value);
      const columns = {
        value_encrypted: sealed?.sealed ?? null,
        key_id: sealed?.keyId ?? null,
        value_length: variable.value.length,
        updated_at: sql<Date>`now()`,
      };
      await tx
        .insertInto('project_environment')
        .values({ project_id: projectId, name: variable.name, ...columns })
        .onConflict((conflict) => conflict.columns(['project_id', 'name']).doUpdateSet(columns))
        .execute();
    }
  }

  /**
   * Throws the `limit_reached` error when a change passes the limits.
   *
   * @param existing - The project's variables now.
   * @param changes - The variables written.
   * @throws HttpException 409 `EnvironmentApiError`.
   */
  private checkLimits(existing: EnvironmentSize[], changes: EnvironmentSize[]): void {
    const problem = environmentLimitProblem(existing, changes);
    if (problem === null) return;
    const body: Pick<EnvironmentApiError, 'code'> = { code: 'limit_reached' };
    throw apiError(ENVIRONMENT_ERROR_HTTP_STATUS, problem, body);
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
      .select(['name', 'value_length', 'updated_at'])
      .where('project_id', '=', projectId)
      .orderBy(sql`name collate "C"`)
      .execute();
    // Parsed with the strict schema: a value field added by mistake fails here.
    return EnvironmentVariableListSchema.parse(
      rows.map((row) => ({
        name: row.name,
        set: row.value_length > 0,
        updatedAt: row.updated_at.toISOString(),
      })),
    );
  }

  /**
   * Checks that a project is the actor's, locking it for a change: one
   * change at a time per project, so the limits hold.
   *
   * @param db - Connection or transaction.
   * @param actor - Owner.
   * @param projectId - Project id.
   * @param lock - Whether to lock the row (`for update`).
   * @throws NotFoundException when absent or owned by someone else.
   */
  private async ownedProject(
    db: Db | Tx,
    actor: Actor,
    projectId: string,
    lock: boolean,
  ): Promise<void> {
    let query = db
      .selectFrom('projects')
      .select('id')
      .where('id', '=', projectId)
      .where(projectMembership(actor.id));
    if (lock) query = query.forUpdate();
    if ((await query.executeTakeFirst()) === undefined) {
      throw new NotFoundException('Project not found');
    }
  }
}
