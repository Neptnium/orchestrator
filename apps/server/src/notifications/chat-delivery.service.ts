import { projectReferenceMembership } from '../organizations/resource-membership.js';
import { usageAlertDeliverable } from '../budgets/usage-alert-delivery.js';
import { BadGatewayException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { type ChatProvider, EventPayloadSchemas } from '@app/protocol';
import { JsonLogger, LOGGER } from '../common/logger.js';
import { secrets } from '../common/secrets.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DATABASE, type Db, type DbOrTx, type Tx } from '../db/database.js';
import { openSessionPermissions } from '../events/pending-permissions.js';
import { JobsService, type JobPayloads } from '../jobs/jobs.service.js';
import { ChatDestinationsService } from './chat-destinations.service.js';
import { chatMessage } from './chat-messages.js';
import { ChatTransport } from './chat-transport.js';

/** Persisted notification fields that identify its permission event. */
export interface PermissionAnchor {
  session_id: string | null;
  request_seq: number | null;
}

/**
 * Reads the exact permission event that raised a needs-input notification.
 * @param db - Connection or transaction.
 * @param anchor - Notification's session and request seq.
 * @returns The request, or null if its event is missing.
 */
export async function notificationPermission(db: DbOrTx, anchor: PermissionAnchor) {
  if (anchor.session_id === null || anchor.request_seq === null) return null;
  const event = await db
    .selectFrom('session_events')
    .select('payload')
    .where('session_id', '=', anchor.session_id)
    .where('seq', '=', anchor.request_seq)
    .where('type', '=', 'permission.requested')
    .executeTakeFirst();
  const parsed = EventPayloadSchemas['permission.requested'].safeParse(event?.payload);
  return parsed.data ?? null;
}

/** Queues durable chat delivery alongside the notification centre write. */
@Injectable()
export class ChatDeliveryService {
  private readonly logger: JsonLogger;

  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(JobsService) private readonly jobs: JobsService,
    @Inject(ChatDestinationsService) private readonly destinations: ChatDestinationsService,
    @Inject(ChatTransport) private readonly transport: ChatTransport,
    @Inject(LOGGER) logger: JsonLogger,
  ) {
    this.logger = logger.child('chat-notifications');
  }

  /** Registers the delivery worker when chat credential encryption is available. */
  async start(): Promise<void> {
    if (!this.destinations.available) return;
    await this.jobs.work('notifications.chat', async (data, job) => {
      await this.deliver(data, await this.jobs.attemptSignal(this.db, job));
    });
  }

  /**
   * Schedules delivery for the current destinations, as part of the alert transaction.
   * @param tx - Notification insertion transaction.
   * @param row - Routing fields of the inserted notification.
   */
  async queue(
    tx: Tx,
    row: { id: string; user_id: string; project_id: string | null; type: string },
  ): Promise<void> {
    const destinations = await this.destinations.effective(tx, row.user_id, row.project_id);
    for (const destination of destinations) {
      await this.jobs.send(
        'notifications.chat',
        { notificationId: row.id, destinationId: destination.id },
        { db: tx, ...(row.type === 'needs_input' ? { startAfter: 2 } : {}) },
      );
    }
  }

  /**
   * Sends a sample through the effective destination for these settings.
   * @param userId - Authenticated user.
   * @param projectId - Previously checked project scope, or null.
   * @param provider - Destination to test.
   * @throws NotFoundException when there is no effective destination.
   * @throws BadGatewayException when the provider could not accept delivery.
   */
  async test(userId: string, projectId: string | null, provider: ChatProvider): Promise<void> {
    const row = (await this.destinations.effective(this.db, userId, projectId)).find(
      (candidate) => candidate.provider === provider,
    );
    if (row === undefined) throw new NotFoundException('No chat destination is configured here');
    const destination = this.destinations.open(row);
    if (destination === null)
      throw new BadGatewayException('The chat destination credentials could not be opened');
    const result = await this.transport.send(
      destination,
      chatMessage(destination, {
        title: 'Test notification',
        description: 'This destination is connected.',
        context: null,
        url: null,
      }),
      AbortSignal.timeout(10_000),
    );
    if (result !== 'accepted')
      throw new BadGatewayException('The provider could not accept the test notification');
  }

  private async deliver(
    data: JobPayloads['notifications.chat'],
    signal: AbortSignal,
  ): Promise<void> {
    const row = await this.db
      .selectFrom('notifications')
      .selectAll()
      .where('id', '=', data.notificationId)
      .where((eb) =>
        projectReferenceMembership(
          eb.ref('notifications.user_id'),
          eb.ref('notifications.project_id'),
        ),
      )
      // Usage alerts carry no project: recheck their recipient's role.
      .where(usageAlertDeliverable())
      .executeTakeFirst();
    if (
      row === undefined ||
      ((row.type === 'needs_input' || row.type === 'resource_requested') && row.read_at !== null)
    )
      return;
    const target = (await this.destinations.effective(this.db, row.user_id, row.project_id)).find(
      (candidate) => candidate.id === data.destinationId,
    );
    if (target === undefined) return;
    const destination = this.destinations.open(target);
    if (destination === null) return;
    const sessionId = row.session_id;
    const origin = this.config.publicOrigin;
    const url = origin === null || sessionId === null ? null : `${origin}/sessions/${sessionId}`;
    let request = row.type === 'needs_input' ? await notificationPermission(this.db, row) : null;
    if (request !== null && sessionId !== null) {
      const current = await this.db
        .selectFrom('sessions')
        .select('last_seq')
        .where('id', '=', sessionId)
        .executeTakeFirst();
      if (current === undefined) return;
      const pending = await openSessionPermissions(this.db, sessionId, current.last_seq);
      if (pending.get(JSON.stringify([request.turnId, request.requestId])) !== row.request_seq)
        request = null;
    }
    const choices =
      request !== null &&
      destination.kind !== 'teams_webhook' &&
      destination.approvals !== undefined
        ? request.options.filter(
            (option) => option.kind === 'allow_once' || option.kind === 'reject_once',
          )
        : [];
    const decisions = [
      ...new Set(
        choices.map((option) =>
          option.kind === 'allow_once' ? ('allow' as const) : ('deny' as const),
        ),
      ),
    ];
    const visible = await this.db
      .selectFrom('notifications')
      .select('id')
      .where('id', '=', row.id)
      .where((eb) => projectReferenceMembership(row.user_id, eb.ref('notifications.project_id')))
      .where(usageAlertDeliverable())
      .executeTakeFirst();
    if (visible === undefined) return;
    signal.throwIfAborted();
    const result = await this.transport.send(
      destination,
      chatMessage(destination, {
        title: row.title,
        description: row.description,
        context: row.context,
        url,
        ...(decisions.length === 0 || request === null
          ? {}
          : {
              approval: {
                value: `${target.id}.${row.id}`,
                title: secrets.redact(request.title).slice(0, 500),
                decisions,
              },
            }),
      }),
      signal,
    );
    if (result === 'retry') throw new Error('Temporary chat notification delivery failure');
    if (result === 'rejected')
      this.logger.warn('chat destination rejected a notification', { provider: target.provider });
  }
}
