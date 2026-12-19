import { AdminMembers } from '../admin-members/MembersPage';
import type { OrganizationSettingsProps } from './OrganizationSettings';

/**
 * Lists members and pending invitations, applies role changes, and shows the
 * organization's agent identities and policy inheritance.
 *
 * @param props - The current organization and actor.
 * @returns The members page.
 */
export function Members({ organization, actor }: OrganizationSettingsProps) {
  return <AdminMembers organization={organization} actor={actor} />;
}
