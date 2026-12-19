import { BUDGETS_SETTINGS_PAGE_PATH, INVITATION_PAGE_PATH } from '@app/protocol';
import { createRoute } from '@tanstack/react-router';
import { shellRoute } from '../../app/shell-route';
import { rootRoute } from '../../routes/root';
import { AcceptInvitationPage } from './AcceptInvitationPage';
import { OrganizationSettings } from './OrganizationSettings';
import { InstancePolicyDefaults } from './Policies';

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
/** The organization team directory. */
export const teams = createRoute({
  getParentRoute: () => shellRoute,
  path: '/settings/organization/teams',
  component: () => <OrganizationSettings section="teams" />,
});
/** The organization invitations route. */
export const invitations = createRoute({
  getParentRoute: () => shellRoute,
  path: '/settings/organization/invitations',
  component: () => <OrganizationSettings section="invitations" />,
});
/** The organization policies page. */
export const policies = createRoute({
  getParentRoute: () => shellRoute,
  path: '/settings/organization/policies',
  component: () => <OrganizationSettings section="policies" />,
});

/** The instance policy defaults page. */
export const policyDefaults = createRoute({
  getParentRoute: () => shellRoute,
  path: '/settings/policy-defaults',
  component: InstancePolicyDefaults,
});

/** The organization provisioning route. */
export const provisioning = createRoute({
  getParentRoute: () => shellRoute,
  path: '/settings/organization/provisioning',
  component: () => <OrganizationSettings section="provisioning" />,
});

/** The shared organization secrets route. */
export const secrets = createRoute({
  getParentRoute: () => shellRoute,
  path: '/settings/organization/secrets',
  component: () => <OrganizationSettings section="secrets" />,
});

/** The organization usage and budgets route. */
export const usage = createRoute({
  getParentRoute: () => shellRoute,
  path: BUDGETS_SETTINGS_PAGE_PATH,
  component: () => <OrganizationSettings section="usage" />,
});
/** The public invitation acceptance route. */
export const invite = createRoute({
  getParentRoute: () => rootRoute,
  path: INVITATION_PAGE_PATH,
  component: AcceptInvitationPage,
});
