import type { FeatureRegistration } from '../../../../app/registration';
import { filesPanelTab } from './files-tab';

export default {
  sidePanelTabs: [{ ...filesPanelTab, order: 20 }],
} satisfies FeatureRegistration;
