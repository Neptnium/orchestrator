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
 * @returns A function opening the Review tab (in the inline panel, or the
 *   sheet when the panel does not fit), or null when there is none.
 */
export function useReviewTarget(): (() => void) | null {
  const { sidePanelTabs } = useShellExtensions();
  const { panelInline, setPanelOpen, setSheetOpen, setPanelTab } = useShellLayout();
  const exists = sidePanelTabs.some((tab) => tab.id === REVIEW_TAB_ID);
  return useMemo(() => {
    if (!exists) return null;
    return () => {
      setPanelTab(REVIEW_TAB_ID);
      if (panelInline) setPanelOpen(true);
      else setSheetOpen(true);
    };
  }, [exists, panelInline, setPanelOpen, setSheetOpen, setPanelTab]);
}
