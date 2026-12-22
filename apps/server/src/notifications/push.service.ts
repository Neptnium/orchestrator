import { projectReferenceMembership } from '../organizations/resource-membership.js';
import { usageAlertDeliverable } from '../budgets/usage-alert-delivery.js';
import { ECDH, randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import {
  type PushSubscriptionInfo,
  type PushSubscriptionRequest,
  toPushMessage,
  type WebPushPublicKey,
} from '@app/protocol';
import { sql } from 'kysely';
import { hashToken } from '../common/crypto.js';
import { JsonLogger, LOGGER } from '../common/logger.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DATABASE, type Db } from '../db/database.js';
import { type JobPayloads, JobsService } from '../jobs/jobs.service.js';
import { Metrics, type PushDeliveryOutcome } from '../observability/metrics.js';
import { NotificationsService, toNotification } from './notifications.service.js';
import {
  generateVapid,
  MAX_PUSH_PLAINTEXT_BYTES,
  openVapid,
  sealVapid,
  type VapidIdentity,
} from './push-crypto.js';
import { decodeRetiredPushKey, type PushConfig, retiredPushKeyWarning } from './push-config.js';
import { prunePushSubscriptions } from './push-subscriptions.js';
import { PushEndpointRejected, PushTransport } from './push-transport.js';

/** Web Push registration, installation keys and durable delivery. */
@Injectable()
export class PushService {
  private readonly encryptionKey: Buffer | null;
  private readonly keys: PushConfig;
  private readonly maxSubscriptions: number;
  private readonly logger: JsonLogger;

  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(APP_CONFIG) config: AppConfig,
    @Inject(JobsService) private readonly jobs: JobsService,
    @Inject(NotificationsService) private readonly notifications: NotificationsService,
    @Inject(PushTransport) private readonly transport: PushTransport,
    @Inject(Metrics) private readonly metrics: Metrics,
    @Inject(LOGGER) logger: JsonLogger,
  ) {
    this.keys = config.push;
    this.encryptionKey = config.push.sealingKey;
    this.logger = logger.child('web-push');
    this.maxSubscriptions = config.push.maxSubscriptionsPerUser;
  }

  /**
   * Warns about the retired variable, moves a stored VAPID key to the derived
   * sealing key, and registers the delivery worker when `ORCH_ENVIRONMENT_KEY`
   * is set.
   */
  async start(): Promise<void> {
    if (this.encryptionKey === null) {
      const pending = retiredPushKeyWarning(this.keys, false);
      if (pending !== null) this.logger.warn(pending);
      return;
    }
    await this.reseal(this.encryptionKey);
    // No row sealed with the retired key is left: the variable can go.
    const warning = retiredPushKeyWarning(this.keys, true);
    if (warning !== null) this.logger.warn(warning);
    await this.jobs.work('notifications.push', async (data, job) => {
      const signal = await this.jobs.attemptSignal(this.db, job);
      await this.deliver(data, signal);
    });
  }

  /**
   * Returns the installation's public key, lazily provisioning it on first use.
   * @returns A public key, or null when push is disabled.
   */
  async publicKey(): Promise<WebPushPublicKey> {
    return { publicKey: this.encryptionKey === null ? null : (await this.identity()).publicKey };
  }

  /**
   * Registers a new HTTPS endpoint or refreshes its keys for the same owner,
   * and drops the user's oldest subscriptions beyond `ORCH_PUSH_SUBSCRIPTIONS_PER_USER`.
   * @param userId - Authenticated subscriber.
   * @param token - Current login cookie for revalidation under the user lock.
   * @param input - Validated browser subscription DTO.
   * @returns The subscription ID and original creation time.
   * @throws ConflictException if the endpoint is already registered to another user.
   * @throws UnauthorizedException if the login was revoked before the subscription write.
   */
  async subscribe(
    userId: string,
    token: string | undefined,
    input: PushSubscriptionRequest,
  ): Promise<PushSubscriptionInfo> {
    if (token === undefined) throw new UnauthorizedException();
    if (this.encryptionKey === null) throw new ServiceUnavailableException('Web Push is disabled');
    const endpoint = canonicalEndpoint(input.endpoint);
    try {
      // The protocol checks the encoding shape. Also reject points off the curve.
      ECDH.convertKey(Buffer.from(input.keys.p256dh, 'base64url'), 'prime256v1');
      await this.transport.validate(endpoint);
    } catch {
      throw new BadRequestException('Invalid push endpoint or receiver keys');
    }
    await this.identity();
    const update = {
      p256dh: input.keys.p256dh,
      auth: input.keys.auth,
      revision: randomUUID(),
      last_success_at: null,
      failure_count: 0,
    };
    const row = await this.db.transaction().execute(async (tx) => {
      // A password reset takes the same user lock before revoking logins and
      // subscriptions. Revalidate after taking it to fence an in-flight request.
      await tx.selectFrom('users').select('id').where('id', '=', userId).forNoKeyUpdate().execute();
      const session = await tx
        .selectFrom('auth_sessions')
        .select('user_id')
        .where('user_id', '=', userId)
        .where('token_hash', '=', hashToken(token))
        .where('expires_at', '>', sql<Date>`clock_timestamp()`)
        .executeTakeFirst();
      if (session === undefined) throw new UnauthorizedException();
      const registered = await tx
        .insertInto('push_subscriptions')
        .values({ id: randomUUID(), user_id: userId, endpoint, ...update })
        .onConflict((conflict) =>
          conflict
            .column('endpoint')
            .doUpdateSet(update)
            .where('push_subscriptions.user_id', '=', userId),
        )
        .returning(['id', 'created_at'])
        .executeTakeFirst();
      if (registered !== undefined) {
        // SEC-09: keep this one and the newest others, up to the cap.
        await prunePushSubscriptions(tx, userId, this.maxSubscriptions, registered.id);
      }
      return registered;
    });
    if (row === undefined) throw new ConflictException('Push endpoint is already registered');
    return { id: row.id, createdAt: row.created_at.toISOString() };
  }

  /**
   * Removes the caller's subscription for an endpoint, if it exists.
   * @param userId - Authenticated subscriber.
   * @param endpoint - Schema-validated HTTPS endpoint.
   */
  async unsubscribe(userId: string, endpoint: string): Promise<void> {
    await this.db
      .deleteFrom('push_subscriptions')
      .where('user_id', '=', userId)
      .where('endpoint', '=', canonicalEndpoint(endpoint))
      .execute();
  }

  private async identity(): Promise<VapidIdentity> {
    const key = this.encryptionKey;
    if (key === null) throw new ServiceUnavailableException('Web Push is disabled');
    const current = this.db.selectFrom('push_vapid_keys').selectAll().where('id', '=', 1);
    let row = await current.executeTakeFirst();
    if (row?.sealed_with === 'push_encryption_key') {
      // Stored by a server of the previous version after this one started
      // (a rolling upgrade): reseal it now, as at start-up.
      await this.reseal(key);
      row = await current.executeTakeFirst();
    }
    if (row === undefined) {
      const identity = generateVapid();
      const inserted = await this.db
        .insertInto('push_vapid_keys')
        .values({
          id: 1,
          public_key: identity.publicKey,
          private_key_ciphertext: sealVapid(identity, key),
          sealed_with: 'environment_key',
        })
        .onConflict((conflict) => conflict.column('id').doNothing())
        .returning('id')
        .executeTakeFirst();
      if (inserted !== undefined) return identity;
      row = await current.executeTakeFirstOrThrow();
    }
    try {
      return openVapid(row.public_key, row.private_key_ciphertext, key);
    } catch {
      throw new ServiceUnavailableException('Web Push could not open the installation key');
    }
  }

  /**
   * Moves the stored VAPID key to the current sealing key, once per change.
   *
   * @remarks
   * A row sealed with a former `ORCH_ENVIRONMENT_KEY` (rotation) or with the
   * retired `ORCH_PUSH_ENCRYPTION_KEY` (upgrade) is resealed with the current
   * derived key. A row from before the derivation that the retired key cannot
   * open (variable removed or wrong) gets a new VAPID pair: browser
   * subscriptions are bound to the old public key, so they are removed and
   * each user turns Web Push on again. A row sealed with a derived key that
   * no configured key opens is left untouched (a wrong `ORCH_ENVIRONMENT_KEY`
   * must not destroy it); Web Push answers 503 until the right key is back.
   * The row lock serializes servers starting together.
   * @param key - Current sealing key.
   */
  private async reseal(key: Buffer): Promise<void> {
    const outcome = await this.db.transaction().execute(async (tx) => {
      const row = await tx
        .selectFrom('push_vapid_keys')
        .selectAll()
        .where('id', '=', 1)
        .forUpdate()
        .executeTakeFirst();
      if (row === undefined) return { kind: 'none' as const };
      const retired = decodeRetiredPushKey(this.keys.retiredKey);
      const candidates =
        row.sealed_with === 'environment_key'
          ? [key, ...this.keys.formerKeys]
          : retired === null
            ? []
            : [retired];
      for (const candidate of candidates) {
        let identity: VapidIdentity;
        try {
          identity = openVapid(row.public_key, row.private_key_ciphertext, candidate);
        } catch {
          continue;
        }
        if (candidate === key) return { kind: 'current' as const };
        await tx
          .updateTable('push_vapid_keys')
          .set({
            private_key_ciphertext: sealVapid(identity, key),
            sealed_with: 'environment_key',
          })
          .where('id', '=', 1)
          .execute();
        return { kind: 'resealed' as const, from: row.sealed_with };
      }
      if (row.sealed_with === 'environment_key') return { kind: 'unreadable' as const };
      const identity = generateVapid();
      await tx
        .updateTable('push_vapid_keys')
        .set({
          public_key: identity.publicKey,
          private_key_ciphertext: sealVapid(identity, key),
          sealed_with: 'environment_key',
        })
        .where('id', '=', 1)
        .execute();
      const removed = await tx.deleteFrom('push_subscriptions').executeTakeFirst();
      return { kind: 'replaced' as const, subscriptions: Number(removed.numDeletedRows) };
    });
    if (outcome.kind === 'resealed') {
      this.logger.info(
        outcome.from === 'environment_key'
          ? 'Web Push key resealed with the current ORCH_ENVIRONMENT_KEY'
          : 'Web Push key resealed with the key derived from ORCH_ENVIRONMENT_KEY',
      );
    } else if (outcome.kind === 'replaced') {
      this.logger.warn(
        'Web Push: the stored VAPID key was sealed with ORCH_PUSH_ENCRYPTION_KEY, which is unset ' +
          'or cannot open it. A new VAPID key replaces it and the existing browser subscriptions ' +
          'were removed: each user turns push notifications off and on again in Settings.',
        { removedSubscriptions: outcome.subscriptions },
      );
    } else if (outcome.kind === 'unreadable') {
      this.logger.warn(
        'Web Push: no configured ORCH_ENVIRONMENT_KEY (current or previous) opens the stored ' +
          'VAPID key; Web Push is unavailable until the key that sealed it is set again.',
      );
    }
  }

  private async deliver(
    data: JobPayloads['notifications.push'],
    signal: AbortSignal,
  ): Promise<void> {
    const subscriptionMatch = { id: data.subscriptionId, revision: data.revision };
    const subscription = await this.db
      .selectFrom('push_subscriptions')
      .where((eb) => eb.and(subscriptionMatch))
      .selectAll()
      .executeTakeFirst();
    if (subscription === undefined) return;
    const identity = await this.identity();
    const counts = await this.notifications.counts(subscription.user_id);
    const row = await this.db
      .selectFrom('notifications')
      .selectAll()
      .where('id', '=', data.notificationId)
      .where('user_id', '=', subscription.user_id)
      .where((eb) =>
        projectReferenceMembership(subscription.user_id, eb.ref('notifications.project_id')),
      )
      // Usage alerts carry no project: recheck their recipient's role.
      .where(usageAlertDeliverable())
      .executeTakeFirst();
    if (row === undefined || (row.type === 'needs_input' && row.read_at !== null)) return;

    const payload = Buffer.from(
      JSON.stringify(toPushMessage(toNotification(row), counts.unreadCount)),
    );
    if (payload.length > MAX_PUSH_PLAINTEXT_BYTES) throw new Error('Push payload too large');
    signal.throwIfAborted();

    let status: number;
    try {
      status = await this.transport.send(
        {
          endpoint: subscription.endpoint,
          keys: { p256dh: subscription.p256dh, auth: subscription.auth },
        },
        payload,
        identity,
        row.id.replaceAll('-', ''),
        signal,
      );
    } catch (error) {
      status = error instanceof PushEndpointRejected ? 400 : 503;
    }
    this.metrics.notificationDeliveries.inc({ channel: 'web_push', outcome: pushOutcome(status) });
    if (status === 404 || status === 410) {
      await this.db
        .deleteFrom('push_subscriptions')
        .where((eb) => eb.and(subscriptionMatch))
        .execute();
      return;
    }
    const update = this.db
      .updateTable('push_subscriptions')
      .where((eb) => eb.and(subscriptionMatch));
    if (status >= 200 && status < 300) {
      await update.set({ last_success_at: sql`clock_timestamp()`, failure_count: 0 }).execute();
      return;
    }
    const result = await update
      .set(({ eb }) => ({ failure_count: eb('failure_count', '+', 1) }))
      .executeTakeFirst();
    if (result.numUpdatedRows > 0n && (status >= 500 || status === 408 || status === 429)) {
      throw new Error(`Temporary Web Push failure (HTTP ${status.toString()})`);
    }
  }
}

/**
 * Names the outcome of a Web Push attempt for the delivery counter.
 *
 * @param status - HTTP status of the push service (503 when it was not reached).
 * @returns `delivered`, `expired` (the subscription is gone and removed),
 *   `failed` (retried) or `rejected` (any other refusal).
 */
function pushOutcome(status: number): PushDeliveryOutcome {
  if (status >= 200 && status < 300) return 'delivered';
  if (status === 404 || status === 410) return 'expired';
  if (status >= 500 || status === 408 || status === 429) return 'failed';
  return 'rejected';
}

function canonicalEndpoint(value: string): string {
  const url = new URL(value);
  // A fragment is never sent over HTTP, so it cannot identify another endpoint.
  url.hash = '';
  return url.href;
}
