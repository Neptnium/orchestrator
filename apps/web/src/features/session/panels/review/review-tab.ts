import type { SidePanelTab } from '../../../../shell/extensions';
import { REVIEW_TAB_ID } from '../../timeline/review-target';
import { ReviewTab } from './ReviewTab';
import { useReviewBadge } from './use-review-badge';

/**
 * The Review tab of the session side panel, as registered with the shell
 * (`src/app/registry.ts`): the review switch (check-circle icon) with the
 * count of comments waiting to be sent, and the panel's sections. Its id is
 * the one the chat's "Review" links open (`timeline/review-target.ts`).
 */
export const reviewPanelTab: SidePanelTab = {
  id: REVIEW_TAB_ID,
  label: 'Review',
  icon: 'review',
  Component: ReviewTab,
  useBadge: useReviewBadge,
};
