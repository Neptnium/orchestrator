import { useSyncExternalStore } from 'react';

/** The application's colour theme: dark unless `<html data-theme="light">`. */
export type AppTheme = 'dark' | 'light';

function read(): AppTheme {
  return document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark';
}

function subscribe(listener: () => void): () => void {
  const observer = new MutationObserver(listener);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  return () => {
    observer.disconnect();
  };
}

/**
 * The theme the application is drawn in (theme.css), which is not always
 * the system's: content that adapts to a colour scheme follows this one.
 *
 * @returns `light` or `dark`, updated when the theme changes.
 */
export function useAppTheme(): AppTheme {
  return useSyncExternalStore(subscribe, read, () => 'dark');
}
