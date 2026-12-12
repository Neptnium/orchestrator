import { useCallback, useSyncExternalStore } from 'react';

/** Media query of the phone layout; the `mobile:` CSS variant (index.css) uses the same. */
export const MOBILE_QUERY = '(max-width: 640px)';

/**
 * The media query list of a query, or null where `matchMedia` does not exist
 * (tests without a stub).
 *
 * @param query - Media query.
 * @returns The list, or null.
 */
function mediaQueryList(query: string): MediaQueryList | null {
  return typeof window.matchMedia === 'function' ? window.matchMedia(query) : null;
}

/**
 * Tells whether a media query matches, and re-renders when that changes.
 *
 * @param query - Media query, such as `(min-width: 1140px)`.
 * @returns True while it matches; false where `matchMedia` does not exist.
 */
export function useMediaQuery(query: string): boolean {
  const subscribe = useCallback(
    (onChange: () => void) => {
      const list = mediaQueryList(query);
      list?.addEventListener('change', onChange);
      return () => {
        list?.removeEventListener('change', onChange);
      };
    },
    [query],
  );
  const snapshot = useCallback(() => mediaQueryList(query)?.matches ?? false, [query]);
  return useSyncExternalStore(subscribe, snapshot, () => false);
}

/**
 * Tells whether the phone layout applies (viewport 640px wide or less), and
 * re-renders when that changes.
 *
 * @returns True on phones.
 */
export function useIsMobile(): boolean {
  return useMediaQuery(MOBILE_QUERY);
}
