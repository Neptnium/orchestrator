import type { FeatureRegistration } from '../../../../app/registration';
import { reviewPanelTab } from './review-tab';

export default {
  sidePanelTabs: [{ ...reviewPanelTab, order: 30 }],
} satisfies FeatureRegistration;
