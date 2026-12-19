import { type RawBuilder, sql } from 'kysely';

/** Notification types about an organization's usage, keyed by organization first. */
export const USAGE_ALERT_TYPES = ['budget_threshold', 'usage_forecast', 'usage_spike'] as const;

/**
 * Tells whether a queued notification may still reach its recipient, for
 * usage alerts.
 *
 * @remarks
 * Usage alerts carry no project, so the project access check of the
 * delivery workers lets them through. They name token counts, spend and
 * scope labels: the recipient must still be an active user and a member of
 * the alert's organization (the first element of its dedupe key), and an
 * owner or admin for forecasts and spikes (a threshold warning also reaches
 * the member or account owner it is about). Other notifications pass.
 *
 * @returns SQL predicate over the `notifications` table.
 */
export function usageAlertDeliverable(): RawBuilder<boolean> {
  return sql<boolean>`(
    notifications.type not in (${sql.join(USAGE_ALERT_TYPES)})
    or exists (
      select 1 from organization_members alert_member
      join users alert_user on alert_user.id = alert_member.user_id
      where alert_member.user_id = notifications.user_id
        and alert_user.disabled_at is null
        and alert_member.organization_id::text =
          substring(notifications.dedupe_key from '^\\["([0-9a-fA-F-]{36})"')
        and (notifications.type = 'budget_threshold'
          or alert_member.role in ('owner', 'admin'))
    )
  )`;
}
