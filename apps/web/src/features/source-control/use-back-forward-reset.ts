import { useEffect, useRef } from 'react';

/**
 * Runs a reset when the page comes back from the browser's back-forward
 * cache: after leaving for a provider (GitHub, GitLab), Back restores the
 * page as it was, with its "Opening GitHub…" state, which would otherwise
 * stay disabled for good.
 *
 * @param reset - Puts the leaving state back to idle.
 */
export function useBackForwardReset(reset: () => void): void {
  const latest = useRef(reset);
  useEffect(() => {
    latest.current = reset;
  });
  useEffect(() => {
    const onPageShow = (event: PageTransitionEvent): void => {
      if (event.persisted) latest.current();
    };
    window.addEventListener('pageshow', onPageShow);
    return () => {
      window.removeEventListener('pageshow', onPageShow);
    };
  }, []);
}
