import { INVITATION_PAGE_PATH } from '@app/protocol';
import { createRoute } from '@tanstack/react-router';
import { shellRoute } from '../../app/shell-route';
import { rootRoute } from '../../routes/root';
import { AcceptInvitationPage } from './AcceptInvitationPage';
import { OrganizationSettings } from './OrganizationSettings';

/** The general organization settings route. */
export const general = createRoute({
  getParentRoute: () => shellRoute,
  path: '/settings/organization',
  component: () => <OrganizationSettings section="general" />,
});
/** The organization members route. */
export const members = createRoute({
  getParentRoute: () => shellRoute,
  path: '/settings/organization/members',
  component: () => <OrganizationSettings section="members" />,
});
/** The organization invitations route. */
export const invitations = createRoute({
  getParentRoute: () => shellRoute,
  path: '/settings/organization/invitations',
  component: () => <OrganizationSettings section="invitations" />,
});
/** The public invitation acceptance route. */
export const invite = createRoute({
  getParentRoute: () => rootRoute,
  path: INVITATION_PAGE_PATH,
  component: AcceptInvitationPage,
});
