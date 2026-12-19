import type { FeatureRegistration } from '../../app/registration';
import {
  general,
  invitations,
  invite,
  members,
  policies,
  policyDefaults,
  provisioning,
  secrets,
  usage,
  teams,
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
      | typeof provisioning
      | typeof secrets
      | typeof usage
      | typeof teams;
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
    { route: secrets, order: 76 },
    { route: usage, order: 77 },
    { route: teams, order: 78 },
  ],
} satisfies FeatureRegistration;
