import { useSyncExternalStore } from 'react';

/** Media query of the phone layout; the `mobile:` CSS variant (index.css) uses the same. */
export const MOBILE_QUERY = '(max-width: 640px)';

/**
 * The media query list of {@link MOBILE_QUERY}, or null where `matchMedia`
 * does not exist (tests without a stub).
 *
 * @returns The list, or null.
 */
function mobileQuery(): MediaQueryList | null {
  return typeof window.matchMedia === 'function' ? window.matchMedia(MOBILE_QUERY) : null;
}

/**
 * Subscribes to changes of the phone layout query.
 *
 * @param onChange - Called when the viewport crosses 640px.
 * @returns The unsubscribe function.
 */
function subscribe(onChange: () => void): () => void {
  const query = mobileQuery();
  query?.addEventListener('change', onChange);
  return () => {
    query?.removeEventListener('change', onChange);
  };
}

/**
 * Current value of the phone layout query.
 *
 * @returns True at 640px wide and below.
 */
function snapshot(): boolean {
  return mobileQuery()?.matches ?? false;
}

/**
 * Tells whether the phone layout applies (viewport 640px wide or less), and
 * re-renders when that changes.
 *
 * @returns True on phones.
 */
export function useIsMobile(): boolean {
  return useSyncExternalStore(subscribe, snapshot, () => false);
}
