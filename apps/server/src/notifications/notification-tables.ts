import type { ChatProvider, NotificationType, SetChatDestination } from '@app/protocol';
import type { ColumnType, Generated } from 'kysely';
import type { GeneratedTimestamp, NullableTimestamp } from '../db/schema.js';

/**
 * Key that sealed the stored VAPID private key: the retired
 * `ORCH_PUSH_ENCRYPTION_KEY`, or the key derived from `ORCH_ENVIRONMENT_KEY`.
 */
export type VapidSealingKey = 'push_encryption_key' | 'environment_key';

/** Database tables owned by the notifications feature. */
export interface NotificationTables {
  chat_notification_destinations: {
    id: string;
    user_id: string;
    project_id: string | null;
    provider: ChatProvider;
    kind: SetChatDestination['kind'];
    approvals: boolean;
    ciphertext: Buffer | null;
    key_id: string | null;
  };
  notification_receipts: {
    user_id: string;
    type: NotificationType;
    dedupe_key: string;
    /**
     * Session the notification was about; receipts are deleted with it. Null
     * for `ci_failed` (deduplicated across sessions) and for older receipts.
     */
    session_id: string | null;
  };
  notifications: {
    id: string;
    position: Generated<string>;
    user_id: string;
    type: NotificationType;
    session_id: string | null;
    project_id: string | null;
    title: string;
    description: string;
    context: string | null;
    pull_request_number: number | null;
    pull_request_url: string | null;
    read_at: NullableTimestamp;
    created_at: GeneratedTimestamp;
    dedupe_key: string;
    /**
     * For `needs_input`: seq of the request that raised it. The unread alert
     * stands for the requests opened from there on (SEC-09). For
     * `action_blocked`: seq of the first refusal it counts. Null for other
     * types and older alerts.
     */
    request_seq: ColumnType<number | null, number | null | undefined, number | null>;
  };
  push_subscriptions: {
    id: string;
    user_id: string;
    endpoint: string;
    p256dh: string;
    auth: string;
    revision: string;
    created_at: GeneratedTimestamp;
    last_success_at: NullableTimestamp;
    failure_count: Generated<number>;
  };
  push_vapid_keys: {
    id: number;
    public_key: string;
    private_key_ciphertext: Buffer;
    /** Which key sealed `private_key_ciphertext` (migration 0941-push-key-derivation). */
    sealed_with: ColumnType<VapidSealingKey, VapidSealingKey | undefined, VapidSealingKey>;
  };
}
