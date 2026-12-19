import type { SidePanelTab } from '../../../../shell/extensions';
import { ReviewTab } from './ReviewTab';
import { useReviewBadge } from './use-review-badge';

/** Id of the side panel's Review tab. */
export const REVIEW_TAB_ID = 'review';

/**
 * The Review tab of the session side panel, as registered with the shell
 * (`src/app/registry.ts`): the review switch (check-circle icon) with the
 * count of comments waiting to be sent, and the panel's sections.
 */
export const reviewPanelTab: SidePanelTab = {
  id: REVIEW_TAB_ID,
  label: 'Review',
  icon: 'review',
  Component: ReviewTab,
  useBadge: useReviewBadge,
};
