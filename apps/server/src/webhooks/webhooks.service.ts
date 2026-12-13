import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  type CreateProjectWebhook,
  type Me,
  type ProjectWebhook,
  type UpdateProjectWebhook,
  type WebhookAttempt,
} from '@app/protocol';
import { type Selectable, sql } from 'kysely';
import { LoginThrottledException } from '../auth/auth.service.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DATABASE, type Db, type DbOrTx } from '../db/database.js';
import {
  openFor,
  type EnvironmentKeys,
  sealFor,
  SealedValueError,
} from '../environment/environment-cipher.js';
import { ProjectsService } from '../projects/projects.service.js';
import type { ProjectWebhooksTable } from './webhook-tables.js';
import { parseWebhookUrl } from './webhook-transport.js';

const MAX_HOOKS = 10;
const PURPOSE = 'outgoing_webhooks';

type HookRow = Selectable<ProjectWebhooksTable>;
/** Decrypted receiver URL and signing secret used only for delivery or rotation. */
export interface WebhookCredentials {
  /** The full HTTP(S) destination URL. */
  url: string;
  /** Shared HMAC signing secret. */
  secret: string;
}

function configAad(row: Pick<HookRow, 'id' | 'project_id'>): string {
  return `${row.project_id}\0${row.id}`;
}

/**
 * Opens an encrypted destination and signing secret for a hook.
 * @param keys - Current and former encryption keys.
 * @param row - Stored configuration and authenticated identifiers.
 * @returns Destination and secret for this hook.
 * @throws SealedValueError if the encrypted configuration is unavailable.
 */
export function openWebhookConfig(
  keys: EnvironmentKeys,
  row: Pick<Selectable<ProjectWebhooksTable>, 'id' | 'project_id' | 'sealed_config' | 'key_id'>,
): WebhookCredentials {
  return JSON.parse(
    openFor(PURPOSE, keys, configAad(row), {
      sealed: row.sealed_config,
      keyId: row.key_id,
    }),
  ) as WebhookCredentials;
}

function present(row: HookRow): ProjectWebhook {
  return {
    id: row.id,
    origin: row.origin,
    events: row.events,
    allowPrivate: row.allow_private,
    createdAt: row.created_at.toISOString(),
  };
}

function checkAdmin(user: Me, allowPrivate?: boolean): void {
  if (allowPrivate === true && user.admin !== true) {
    throw new ForbiddenException('Only an instance admin can allow private destinations');
  }
}

/** Manages webhook configuration, test deliveries and safe logs for project owners. */
@Injectable()
export class WebhooksService {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(ProjectsService) private readonly projects: ProjectsService,
  ) {}

  /**
   * Reseals webhook configuration under the current key at startup when former keys are supplied.
   * Each update compares the original envelope to preserve concurrent edits.
   */
  async rotateKeys(): Promise<void> {
    const { current, previous } = this.config.environmentKeys;
    if (current === null || previous.length === 0) return;
    const formerIds = previous.map(({ id }) => id);
    const rows = await this.db
      .selectFrom('project_webhooks')
      .selectAll()
      .where('key_id', 'in', formerIds)
      .execute();
    for (const row of rows) {
      let credentials;
      try {
        credentials = openWebhookConfig(this.config.environmentKeys, row);
      } catch (error) {
        if (error instanceof SealedValueError) continue;
        throw error;
      }
      // Rotation keeps the stored network policy, even for an endpoint
      // whose private access has since been disabled.
      const next = this.seal(row, credentials, true);
      await this.db
        .updateTable('project_webhooks')
        .set(next)
        .where('id', '=', row.id)
        .where('sealed_config', '=', row.sealed_config)
        .execute();
    }
  }

  /**
   * Lists webhooks for an owned project.
   * @param user - Project owner.
   * @param projectId - Project id.
   * @returns Redacted webhook records and whether encrypted writes are enabled.
   */
  async list(user: Me, projectId: string) {
    await this.projects.requireOwned(user, projectId);
    const rows = await this.db
      .selectFrom('project_webhooks')
      .selectAll()
      .where('project_id', '=', projectId)
      .orderBy('created_at', 'desc')
      .execute();
    return {
      webhooks: rows.map(present),
      encryptionAvailable: this.config.environmentKeys.current !== null,
    };
  }

  /**
   * Creates and subscribes a webhook.
   * @param user - Project owner.
   * @param projectId - Project id.
   * @param input - URL, signing secret, events and private network policy.
   * @returns Redacted webhook record.
   */
  async create(user: Me, projectId: string, input: CreateProjectWebhook): Promise<ProjectWebhook> {
    return this.db.transaction().execute(async (tx) => {
      await this.projects.requireOwned(user, projectId, tx);
      // Serialize the per-project limit without locking session or outbox rows.
      await tx
        .selectFrom('projects')
        .select('id')
        .where('id', '=', projectId)
        .forUpdate()
        .executeTakeFirstOrThrow();
      const { count } = await tx
        .selectFrom('project_webhooks')
        .select((eb) => eb.fn.countAll<number>().as('count'))
        .where('project_id', '=', projectId)
        .executeTakeFirstOrThrow();
      if (count >= MAX_HOOKS) throw new ConflictException('This project already has 10 webhooks');
      checkAdmin(user, input.allowPrivate);
      const identity = { id: randomUUID(), project_id: projectId };
      const allowPrivate = input.allowPrivate ?? false;
      const row = await tx
        .insertInto('project_webhooks')
        .values({
          ...identity,
          events: input.events,
          allow_private: allowPrivate,
          ...this.seal(identity, input, allowPrivate),
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      return present(row);
    });
  }

  /**
   * Updates subscriptions, destination or signing secret.
   * @param user - Project owner.
   * @param projectId - Project id.
   * @param id - Webhook id.
   * @param input - Fields to change.
   * @returns Redacted webhook record.
   */
  async update(
    user: Me,
    projectId: string,
    id: string,
    input: UpdateProjectWebhook,
  ): Promise<ProjectWebhook> {
    return this.db.transaction().execute(async (tx) => {
      await this.projects.requireOwned(user, projectId, tx);
      const row = await this.requireHook(tx, projectId, id, true);
      checkAdmin(user, input.allowPrivate);
      const allowPrivate = input.allowPrivate ?? (input.url === undefined && row.allow_private);
      let config: Partial<Pick<HookRow, 'origin' | 'sealed_config' | 'key_id'>> = {};
      if (input.url !== undefined || input.secret !== undefined) {
        let url = input.url;
        let secret = input.secret;
        if (url === undefined || secret === undefined) {
          try {
            const previous = openWebhookConfig(this.config.environmentKeys, row);
            url ??= previous.url;
            secret ??= previous.secret;
          } catch (error) {
            if (!(error instanceof SealedValueError)) throw error;
            throw new ConflictException(
              'Provide both a new URL and signing secret to replace unavailable configuration',
            );
          }
        }
        config = this.seal(row, { url, secret }, allowPrivate);
      }
      const next = await tx
        .updateTable('project_webhooks')
        .set({ ...config, events: input.events ?? row.events, allow_private: allowPrivate })
        .where('id', '=', id)
        .returningAll()
        .executeTakeFirstOrThrow();
      return present(next);
    });
  }

  /**
   * Removes a webhook and its delivery history, cancelling queued work.
   * @param user - Project owner.
   * @param projectId - Project id.
   * @param id - Webhook id.
   */
  async remove(user: Me, projectId: string, id: string): Promise<void> {
    await this.projects.requireOwned(user, projectId);
    const removed = await this.db
      .deleteFrom('project_webhooks')
      .where('project_id', '=', projectId)
      .where('id', '=', id)
      .returning('id')
      .executeTakeFirst();
    if (removed === undefined) throw new NotFoundException('Webhook not found');
  }

  /**
   * Enqueues a test through the same persistent outbox as production deliveries.
   * @param user - Project owner.
   * @param projectId - Project id.
   * @param id - Webhook id.
   * @returns The id for correlating the test and its attempts.
   */
  async test(user: Me, projectId: string, id: string): Promise<{ deliveryId: string }> {
    return this.db.transaction().execute(async (tx) => {
      await this.projects.requireOwned(user, projectId, tx);
      await this.requireHook(tx, projectId, id, true);
      const recent = await tx
        .selectFrom('webhook_deliveries')
        .select('id')
        .where('webhook_id', '=', id)
        .where('event', '=', 'webhook.test')
        .where('occurred_at', '>', sql<Date>`statement_timestamp() - interval '10 seconds'`)
        .limit(1)
        .executeTakeFirst();
      if (recent !== undefined)
        throw new LoginThrottledException(10, 'Test delivery was already queued recently');
      const delivery = await tx
        .insertInto('webhook_deliveries')
        .values({
          webhook_id: id,
          event: 'webhook.test',
          occurred_at: sql<Date>`statement_timestamp()`,
          data: '{}',
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      return { deliveryId: delivery.id };
    });
  }

  /**
   * Lists up to 100 attempts, with only safe diagnostics.
   * @param user - Project owner.
   * @param projectId - Project id.
   * @param id - Webhook id.
   * @returns Attempts ordered by newest delivery then latest attempt.
   */
  async attempts(user: Me, projectId: string, id: string): Promise<WebhookAttempt[]> {
    await this.projects.requireOwned(user, projectId);
    await this.requireHook(this.db, projectId, id);
    const rows = await this.db
      .selectFrom('webhook_attempts as attempt')
      .innerJoin('webhook_deliveries as delivery', 'delivery.id', 'attempt.delivery_id')
      .selectAll('attempt')
      .select('delivery.event')
      .where('delivery.webhook_id', '=', id)
      .orderBy('delivery.occurred_at', 'desc')
      .orderBy('attempt.delivery_id', 'desc')
      .orderBy('attempt.attempt', 'desc')
      .limit(100)
      .execute();
    return rows.map((row) => ({
      deliveryId: row.delivery_id,
      event: row.event,
      attempt: row.attempt,
      startedAt: row.started_at.toISOString(),
      finishedAt: row.finished_at?.toISOString() ?? null,
      statusCode: row.status_code,
      failure: row.failure,
      nextAttemptAt: row.next_attempt_at?.toISOString() ?? null,
    }));
  }

  private seal(
    row: Pick<HookRow, 'id' | 'project_id'>,
    credentials: WebhookCredentials,
    allowPrivate: boolean,
  ) {
    const key = this.config.environmentKeys.current;
    if (key === null)
      throw new ServiceUnavailableException('Set ORCH_ENVIRONMENT_KEY to configure webhooks');
    const url = parseWebhookUrl(credentials.url, allowPrivate);
    if (url === null)
      throw new BadRequestException('Webhook destination must be an allowed HTTP or HTTPS URL');
    const { sealed, keyId } = sealFor(
      PURPOSE,
      key,
      configAad(row),
      JSON.stringify({
        url: url.href,
        secret: credentials.secret,
      }),
    );
    return { origin: url.origin, sealed_config: sealed, key_id: keyId };
  }

  private async requireHook(
    db: DbOrTx,
    projectId: string,
    id: string,
    lock = false,
  ): Promise<HookRow> {
    const row = await db
      .selectFrom('project_webhooks')
      .selectAll()
      .where('project_id', '=', projectId)
      .where('id', '=', id)
      .$if(lock, (query) => query.forUpdate())
      .executeTakeFirst();
    if (row === undefined) throw new NotFoundException('Webhook not found');
    return row;
  }
}
