import type { FeatureRegistration } from '../../app/registration';
import { taskSyncRoute } from './routes';

declare module '../../app/registration' {
  interface ShellFeatureRoutes {
    taskSync: typeof taskSyncRoute;
  }
}

/** Its sidebar row lives in the Factory group of `features/jobs` (JobsSidebar.tsx). */
export default {
  shellRoutes: [{ route: taskSyncRoute, order: 90 }],
} satisfies FeatureRegistration;
