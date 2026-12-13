import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  Inject,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  ChatDestinationSchema,
  type ChatDestination,
  type ChatNotificationSettings,
  type ChatProvider,
  type SetChatDestination,
} from '@app/protocol';
import type { Selectable } from 'kysely';
import { JsonLogger, LOGGER } from '../common/logger.js';
import { secrets } from '../common/secrets.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DATABASE, type Db, type DbOrTx, type Tx } from '../db/database.js';
import { openFor, sealFor } from '../environment/environment-cipher.js';
import { validateChatDestination } from './chat-transport.js';
import type { NotificationTables } from './notification-tables.js';

/** The persisted route for one provider and owner scope. */
export type ChatDestinationRow = Selectable<NotificationTables['chat_notification_destinations']>;

/** The public Slack callback path configured in a Slack app. */
export const SLACK_INTERACTIONS_PATH = '/api/webhooks/slack/interactions';

const providers = ['slack', 'teams'] as const;

function aad(row: Pick<ChatDestinationRow, 'id' | 'user_id' | 'project_id' | 'provider'>) {
  return JSON.stringify([row.id, row.user_id, row.project_id, row.provider]);
}

function redactCredentials(destination: ChatDestination): void {
  if (destination.kind === 'slack_bot') secrets.add(destination.botToken);
  else secrets.add(destination.webhookUrl);
  if (destination.kind !== 'teams_webhook' && destination.approvals !== undefined) {
    secrets.add(destination.approvals.signingSecret);
  }
}

/** Stores and resolves the user's chat settings, with project overrides. */
@Injectable()
export class ChatDestinationsService {
  private readonly logger: JsonLogger;

  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(LOGGER) logger: JsonLogger,
  ) {
    this.logger = logger.child('chat-notifications');
  }

  /** Whether the server can open and store chat credentials. */
  get available(): boolean {
    return this.config.environmentKeys.current !== null;
  }

  /**
   * Returns safe status for each provider in this settings scope.
   * @param userId - Authenticated user.
   * @param projectId - Owned project, or null for account defaults.
   * @returns Connection status and public Slack callback URL, when configured.
   */
  async status(userId: string, projectId: string | null): Promise<ChatNotificationSettings> {
    await this.requireScope(this.db, userId, projectId);
    const rows = await this.candidates(this.db, userId, projectId);
    const status = (provider: ChatProvider): ChatNotificationSettings[ChatProvider] => {
      const row = rows.find((row) => row.provider === provider && row.project_id === projectId);
      if (row === undefined) {
        return rows.some((row) => row.provider === provider) ? 'inherited' : 'unconfigured';
      }
      return row.kind === 'disabled' ? 'disabled' : { kind: row.kind, approvals: row.approvals };
    };
    return {
      available: this.available,
      interactionUrl:
        this.config.publicOrigin?.startsWith('https://') === true
          ? `${this.config.publicOrigin}${SLACK_INTERACTIONS_PATH}`
          : null,
      slack: status('slack'),
      teams: status('teams'),
    };
  }

  /**
   * Replaces one destination and revokes older messages and scheduled sends.
   * @param userId - Authenticated user.
   * @param projectId - Owned project, or null for account defaults.
   * @param provider - Provider selected in settings.
   * @param input - New write-only settings or a project opt-out.
   */
  async set(
    userId: string,
    projectId: string | null,
    provider: ChatProvider,
    input: SetChatDestination,
  ): Promise<void> {
    const key = this.config.environmentKeys.current;
    if (input.kind === 'disabled') {
      if (projectId === null)
        throw new BadRequestException('Only a project can disable inherited delivery');
    } else {
      redactCredentials(input);
      if (key === null)
        throw new ServiceUnavailableException('Chat settings encryption is unavailable');
      try {
        if (validateChatDestination(input) !== provider) throw new Error();
      } catch {
        throw new BadRequestException('Enter valid credentials for this provider');
      }
    }
    await this.db.transaction().execute(async (tx) => {
      await this.lockOwner(tx, userId);
      await this.requireScope(tx, userId, projectId);
      const identity = {
        id: randomUUID(),
        user_id: userId,
        project_id: projectId,
        provider,
      };
      const stored =
        key === null || input.kind === 'disabled'
          ? null
          : sealFor('chat_notifications', key, aad(identity), JSON.stringify(input));
      await tx
        .insertInto('chat_notification_destinations')
        .values({
          ...identity,
          kind: input.kind,
          approvals:
            input.kind !== 'disabled' &&
            input.kind !== 'teams_webhook' &&
            input.approvals !== undefined,
          ciphertext: stored?.sealed ?? null,
          key_id: stored?.keyId ?? null,
        })
        .onConflict((conflict) =>
          conflict.columns(['user_id', 'project_id', 'provider']).doUpdateSet((eb) => ({
            id: eb.ref('excluded.id'),
            kind: eb.ref('excluded.kind'),
            approvals: eb.ref('excluded.approvals'),
            ciphertext: eb.ref('excluded.ciphertext'),
            key_id: eb.ref('excluded.key_id'),
          })),
        )
        .execute();
    });
  }

  /**
   * Removes an account default or returns a project to inheritance.
   * @param userId - Authenticated user.
   * @param projectId - Owned project, or null for account defaults.
   * @param provider - Provider selected in settings.
   */
  async remove(userId: string, projectId: string | null, provider: ChatProvider): Promise<void> {
    await this.db.transaction().execute(async (tx) => {
      await this.lockOwner(tx, userId);
      await this.requireScope(tx, userId, projectId);
      await this.exact(tx, userId, projectId, provider).execute();
    });
  }

  /**
   * Gets effective enabled destinations, preferring a project's explicit settings.
   * @param db - Connection or transaction.
   * @param userId - Owner.
   * @param projectId - Project of an alert, or null.
   * @returns The selected destinations.
   */
  async effective(
    db: DbOrTx,
    userId: string,
    projectId: string | null,
  ): Promise<ChatDestinationRow[]> {
    if (!this.available) return [];
    const rows = await this.candidates(db, userId, projectId);
    return providers.flatMap((provider) => {
      const choices = rows.filter((row) => row.provider === provider);
      const selected = choices.find((row) => row.project_id === projectId) ?? choices[0];
      return selected === undefined || selected.kind === 'disabled' ? [] : [selected];
    });
  }

  /**
   * Opens credentials for delivery or callback verification.
   * @param row - Destination selected from Postgres.
   * @returns Credentials, or null if unavailable or invalid.
   */
  open(row: ChatDestinationRow): ChatDestination | null {
    if (row.ciphertext === null || row.key_id === null) return null;
    try {
      const text = openFor('chat_notifications', this.config.environmentKeys, aad(row), {
        sealed: row.ciphertext,
        keyId: row.key_id,
      });
      const parsed = ChatDestinationSchema.parse(JSON.parse(text));
      if (parsed.kind !== row.kind) return null;
      redactCredentials(parsed);
      return parsed;
    } catch {
      this.logger.warn('could not open a chat notification destination');
      return null;
    }
  }

  /** Registers stored credentials for redaction and rotates envelopes when a former key opens them. */
  async start(): Promise<void> {
    const key = this.config.environmentKeys.current;
    if (key === null) return;
    const rows = await this.db
      .selectFrom('chat_notification_destinations')
      .selectAll()
      .where('key_id', 'is not', null)
      .execute();
    for (const row of rows) {
      const destination = this.open(row);
      if (destination === null || row.key_id === key.id) continue;
      const { sealed, keyId } = sealFor(
        'chat_notifications',
        key,
        aad(row),
        JSON.stringify(destination),
      );
      await this.db
        .updateTable('chat_notification_destinations')
        .set({ ciphertext: sealed, key_id: keyId })
        .where('id', '=', row.id)
        .where('key_id', '=', row.key_id)
        .execute();
    }
  }

  /**
   * Serializes changes to routing with notification writes and approval checks.
   * @param tx - Active transaction.
   * @param userId - Destination owner.
   */
  async lockOwner(tx: Tx, userId: string): Promise<void> {
    await tx.selectFrom('users').select('id').where('id', '=', userId).forNoKeyUpdate().execute();
  }

  private candidates(db: DbOrTx, userId: string, projectId: string | null) {
    return db
      .selectFrom('chat_notification_destinations')
      .selectAll()
      .where('user_id', '=', userId)
      .where((eb) =>
        projectId === null
          ? eb('project_id', 'is', null)
          : eb.or([eb('project_id', 'is', null), eb('project_id', '=', projectId)]),
      )
      .execute();
  }

  private async requireScope(db: DbOrTx, userId: string, projectId: string | null): Promise<void> {
    if (projectId === null) return;
    const project = await db
      .selectFrom('projects')
      .select('id')
      .where('id', '=', projectId)
      .where(projectMembership(userId))
      .executeTakeFirst();
    if (project === undefined) throw new NotFoundException('Project not found');
  }

  private exact(db: DbOrTx, userId: string, projectId: string | null, provider: ChatProvider) {
    return db
      .deleteFrom('chat_notification_destinations')
      .where('user_id', '=', userId)
      .where('provider', '=', provider)
      .where('project_id', projectId === null ? 'is' : '=', projectId);
  }
}
import { projectMembership } from '../organizations/resource-membership.js';
