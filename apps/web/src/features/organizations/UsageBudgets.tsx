import { IdSchema } from '@app/protocol';
import { useSearch } from '@tanstack/react-router';
import { AdminUsagePage } from '../admin-usage/AdminUsagePage';
import { FieldMessage } from '../project-settings/layout';
import { actionReason } from './access';
import type { OrganizationSettingsProps } from './OrganizationSettings';

/**
 * Displays consumption and manages limits for the selected organization.
 * @param props - Organization and caller's current role.
 * @returns The usage page, or why the caller cannot see it.
 */
export function UsageBudgets({ organization, actor }: OrganizationSettingsProps) {
  // `?member=<userId>` (the member page's link) pre-selects the member filter.
  const search: Record<string, unknown> = useSearch({ strict: false });
  const member = IdSchema.safeParse(search.member).data;
  if (actionReason(actor, 'budgets.read') !== null)
    return <FieldMessage>Organization admins and owners can view usage and limits.</FieldMessage>;
  return (
    <AdminUsagePage
      organizationId={organization.id}
      mayManage={actionReason(actor, 'budgets.manage') === null}
      {...(member === undefined ? {} : { initialMemberId: member })}
    />
  );
}
