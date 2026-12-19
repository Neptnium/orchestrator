import type { FeatureRegistration } from '../../app/registration';
import { FactoryRail, FactorySection } from './FactorySection';
import { taskSyncRoute } from './routes';

declare module '../../app/registration' {
  interface ShellFeatureRoutes {
    taskSync: typeof taskSyncRoute;
  }
}

export default {
  shellRoutes: [{ route: taskSyncRoute, order: 90 }],
  sidebarSections: [
    { id: 'factory', Component: FactorySection, RailComponent: FactoryRail, order: 15 },
  ],
} satisfies FeatureRegistration;
