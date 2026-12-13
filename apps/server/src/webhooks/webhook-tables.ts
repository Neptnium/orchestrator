import type { WebhookDeliveryEvent, WebhookEvent, WebhookFailure } from '@app/protocol';
import type { ColumnType, Generated } from 'kysely';
import type { GeneratedTimestamp, NullableTimestamp, Timestamp } from '../db/schema.js';

/** Project webhook configuration, with only the origin in cleartext. */
export interface ProjectWebhooksTable {
  id: string;
  project_id: string;
  origin: string;
  events: WebhookEvent[];
  allow_private: boolean;
  sealed_config: Buffer;
  key_id: string;
  created_at: GeneratedTimestamp;
}

/** One signed message, with retry scheduling and a reclaimable lease. */
export interface WebhookDeliveriesTable {
  id: Generated<string>;
  webhook_id: string;
  event: WebhookDeliveryEvent;
  occurred_at: Timestamp;
  data: ColumnType<object, string, string>;
  next_attempt_at: ColumnType<Date | null, undefined, Date | null>;
  attempt_count: Generated<number>;
  claim_id: Generated<string | null>;
  finished_at: NullableTimestamp;
}

/** Safe metadata from one attempt to send a message. */
export interface WebhookAttemptsTable {
  delivery_id: string;
  attempt: number;
  started_at: GeneratedTimestamp;
  finished_at: NullableTimestamp;
  status_code: Generated<number | null>;
  failure: Generated<WebhookFailure | null>;
  next_attempt_at: NullableTimestamp;
}
