import type { FeatureRegistration } from '../../app/registration';
import { OrganizationSwitcher } from './OrganizationSwitcher';
import {
  general,
  invitations,
  invite,
  members,
  policies,
  policyDefaults,
  provisioning,
} from './routes';

declare module '../../app/registration' {
  interface PublicFeatureRoutes {
    invitation: typeof invite;
  }
  interface ShellFeatureRoutes {
    organizations:
      | typeof general
      | typeof members
      | typeof invitations
      | typeof policies
      | typeof policyDefaults
      | typeof provisioning;
  }
}

export default {
  publicRoutes: [{ route: invite, order: 30 }],
  shellRoutes: [
    { route: general, order: 70 },
    { route: members, order: 71 },
    { route: invitations, order: 72 },
    { route: policies, order: 73 },
    { route: policyDefaults, order: 74 },
    { route: provisioning, order: 75 },
  ],
  sidebarSections: [{ id: 'organization', order: 5, Component: OrganizationSwitcher }],
} satisfies FeatureRegistration;
