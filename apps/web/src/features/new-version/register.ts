import type { FeatureRegistration } from '../../app/registration';
import { NewVersionBanner } from './NewVersionBanner';

export default {
  // Before the kill switch banner: a reload comes first.
  banners: [{ id: 'new-version', Component: NewVersionBanner, order: 5 }],
} satisfies FeatureRegistration;
