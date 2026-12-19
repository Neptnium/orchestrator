import type { FeatureRegistration } from '../../app/registration';
import { FactoryRail, FactorySection } from './JobsSidebar';
import { jobsRoute } from './routes';

declare module '../../app/registration' {
  interface ShellFeatureRoutes {
    jobs: typeof jobsRoute;
  }
}

export default {
  shellRoutes: [{ route: jobsRoute, order: 65 }],
  sidebarSections: [
    { id: 'factory', Component: FactorySection, RailComponent: FactoryRail, order: 5 },
  ],
} satisfies FeatureRegistration;
