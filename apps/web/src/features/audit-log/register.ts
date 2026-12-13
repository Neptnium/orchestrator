import type { FeatureRegistration } from '../../app/registration';
import { auditLogRoute } from './routes';

declare module '../../app/registration' {
  interface ShellFeatureRoutes {
    auditLog: typeof auditLogRoute;
  }
}

export default {
  shellRoutes: [{ route: auditLogRoute, order: 91 }],
} satisfies FeatureRegistration;
