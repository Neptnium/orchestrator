import type { FeatureRegistration } from '../../app/registration';
import { AdminGroup, AdminRail } from './AdminGroup';

/** Between the Sessions group (10) and Projects (20), as in the reference sidebar. */
export default {
  sidebarSections: [{ id: 'admin', Component: AdminGroup, RailComponent: AdminRail, order: 15 }],
} satisfies FeatureRegistration;
