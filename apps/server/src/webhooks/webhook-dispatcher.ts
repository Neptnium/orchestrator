import { createHmac, randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { WebhookPayloadSchema, type WebhookFailure } from '@app/protocol';
import { sql } from 'kysely';
import { JsonLogger, LOGGER } from '../common/logger.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DATABASE, type Db } from '../db/database.js';
import { WebhookTransport } from './webhook-transport.js';
import { openWebhookConfig } from './webhooks.service.js';

const BATCH_SIZE = 4;
const RETRY_SECONDS = [10, 60, 300, 1800, 7200];
const MAX_ATTEMPTS = RETRY_SECONDS.length + 1;

type AttemptResult = { statusCode: number | null; failure: WebhookFailure | null };

function shouldRetry(result: AttemptResult): boolean {
  const { statusCode, failure } = result;
  return (
    failure === 'timeout' ||
    failure === 'network_error' ||
    (statusCode !== null && (statusCode >= 500 || [408, 425, 429].includes(statusCode)))
  );
}

/** Claims and delivers webhooks from Postgres with bounded concurrency and reclaimable leases. */
@Injectable()
export class WebhookDispatcher {
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<void> | null = null;
  private readonly logger: JsonLogger;

  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(WebhookTransport) private readonly transport: WebhookTransport,
    @Inject(LOGGER) logger: JsonLogger,
  ) {
    this.logger = logger.child('webhooks');
  }

  /** Starts polling after the schema and the server are ready. */
  start(): void {
    if (this.timer !== null) return;
    this.timer = setInterval(() => {
      if (this.running !== null) return;
      this.running = this.tick()
        .catch(() => {
          this.logger.warn('webhook dispatch failed; pending work can be reclaimed');
        })
        .finally(() => {
          this.running = null;
        });
    }, 1000).unref();
  }

  /** Stops taking new claims and waits for the bounded batch already in flight. */
  async stop(): Promise<void> {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
    await this.running;
  }

  /** Takes one batch of due work and commits each attempt outcome. */
  async tick(): Promise<void> {
    const claims = await this.claim();
    // Wait for every send even if one outcome cannot be recorded.
    const results = await Promise.allSettled(claims.map((claim) => this.deliver(claim)));
    if (results.some(({ status }) => status === 'rejected'))
      throw new Error('Webhook outcome write failed');

    // Keep a 30-day log, with bounded deletes and cascade to its attempts.
    await sql`
      delete from webhook_deliveries where id in (
        select id from webhook_deliveries where finished_at < now() - interval '30 days'
        order by finished_at limit 100 for update skip locked
      )
    `.execute(this.db);
  }

  private async claim() {
    return this.db.transaction().execute(async (tx) => {
      const deliveries = await tx
        .selectFrom('webhook_deliveries')
        .selectAll()
        .where('next_attempt_at', '<=', sql<Date>`statement_timestamp()`)
        .orderBy('next_attempt_at')
        .limit(BATCH_SIZE)
        .forUpdate()
        .skipLocked()
        .execute();
      const claims = [];
      for (const delivery of deliveries) {
        const { id, attempt_count: attempts } = delivery;
        if (delivery.claim_id !== null) {
          await tx
            .updateTable('webhook_attempts')
            .set({ failure: 'interrupted', finished_at: sql<Date>`statement_timestamp()` })
            .where('delivery_id', '=', id)
            .where('attempt', '=', attempts)
            .execute();
        }
        if (attempts >= MAX_ATTEMPTS) {
          await tx
            .updateTable('webhook_deliveries')
            .set({
              claim_id: null,
              next_attempt_at: null,
              finished_at: sql<Date>`statement_timestamp()`,
            })
            .where('id', '=', id)
            .execute();
          continue;
        }
        const attempt = attempts + 1;
        const claimId = randomUUID();
        await tx
          .updateTable('webhook_deliveries')
          .set({
            claim_id: claimId,
            attempt_count: attempt,
            next_attempt_at: sql<Date>`statement_timestamp() + interval '30 seconds'`,
          })
          .where('id', '=', id)
          .execute();
        await tx
          .insertInto('webhook_attempts')
          .values({
            delivery_id: id,
            attempt,
          })
          .execute();
        claims.push({ ...delivery, claimId, attempt });
      }
      return claims;
    });
  }

  private async deliver(
    claim: Awaited<ReturnType<WebhookDispatcher['claim']>>[number],
  ): Promise<void> {
    const hook = await this.db
      .selectFrom('project_webhooks')
      .selectAll()
      .where('id', '=', claim.webhook_id)
      .executeTakeFirst();
    if (hook === undefined) return;
    let credentials;
    try {
      credentials = openWebhookConfig(this.config.environmentKeys, hook);
    } catch {
      await this.finish(claim, { statusCode: null, failure: 'credential_unavailable' });
      return;
    }
    const payload = WebhookPayloadSchema.parse({
      ...claim.data,
      id: claim.id,
      event: claim.event,
      projectId: hook.project_id,
      occurredAt: claim.occurred_at.toISOString(),
    });
    const body = JSON.stringify(payload);
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = createHmac('sha256', credentials.secret)
      .update(`${timestamp}.`)
      .update(body)
      .digest('hex');
    const result = await this.transport.send(credentials.url, hook.allow_private, body, {
      'X-Orch-Webhook-Timestamp': timestamp,
      'X-Orch-Webhook-Signature': `sha256=${signature}`,
      'X-Orch-Webhook-Delivery': claim.id,
    });
    await this.finish(claim, result);
  }

  private async finish(
    claim: { id: string; claimId: string; attempt: number },
    result: AttemptResult,
  ): Promise<void> {
    const backoff = shouldRetry(result) ? RETRY_SECONDS[claim.attempt - 1] : undefined;
    await this.db.transaction().execute(async (tx) => {
      const delivery = await tx
        .updateTable('webhook_deliveries')
        .set({
          claim_id: null,
          next_attempt_at:
            backoff === undefined
              ? null
              : sql<Date>`statement_timestamp() + ${backoff} * interval '1 second'`,
          finished_at: backoff === undefined ? sql<Date>`statement_timestamp()` : null,
        })
        .where('id', '=', claim.id)
        .where('claim_id', '=', claim.claimId)
        .returning('next_attempt_at')
        .executeTakeFirst();
      if (delivery === undefined) return;
      await tx
        .updateTable('webhook_attempts')
        .set({
          status_code: result.statusCode,
          failure: result.failure,
          finished_at: sql<Date>`statement_timestamp()`,
          next_attempt_at: delivery.next_attempt_at,
        })
        .where('delivery_id', '=', claim.id)
        .where('attempt', '=', claim.attempt)
        .execute();
    });
  }
}
