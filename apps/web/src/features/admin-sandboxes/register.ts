import type { FeatureRegistration } from '../../app/registration';
import { adminSandboxesRoute } from './routes';

declare module '../../app/registration' {
  interface ShellFeatureRoutes {
    adminSandboxes: typeof adminSandboxesRoute;
  }
}

export default {
  shellRoutes: [{ route: adminSandboxesRoute, order: 92 }],
} satisfies FeatureRegistration;
