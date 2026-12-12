import { useMemo } from 'react';
import { useShellExtensions } from '../../../shell/extensions';
import { useShellLayout } from '../../../shell/layout';

/** Id of the side panel tab the files card's "Review" link opens. */
export const REVIEW_TAB_ID = 'review';

/**
 * Where the files card's "Review" link leads: the Review tab of the side
 * panel, when a feature registered one (`sidePanelTabs` in
 * `app/registry.ts`). Without it the card shows no link.
 *
 * @param openSheet - Opens the phone's panel sheet (the page owns it).
 * @returns A function opening the Review tab, or null when there is none.
 */
export function useReviewTarget(openSheet: () => void): (() => void) | null {
  const { sidePanelTabs } = useShellExtensions();
  const { isMobile, setPanelOpen, setPanelTab } = useShellLayout();
  const exists = sidePanelTabs.some((tab) => tab.id === REVIEW_TAB_ID);
  return useMemo(() => {
    if (!exists) return null;
    return () => {
      setPanelTab(REVIEW_TAB_ID);
      if (isMobile) openSheet();
      else setPanelOpen(true);
    };
  }, [exists, isMobile, openSheet, setPanelOpen, setPanelTab]);
}
