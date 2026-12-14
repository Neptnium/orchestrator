import { useRouter } from '@tanstack/react-router';
import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { isSettingsPath } from './paths';

const SettingsContext = createContext({
  query: '',
  setQuery: (_query: string): void => undefined,
  returnTo: '/',
});

/**
 * Shares settings search between the sidebar and page. Record the route that
 * led into settings, even when the user then visits a different section.
 * @param props - Signed-in workspace.
 * @returns The settings navigation context.
 */
export function SettingsNavigationProvider({ children }: { children: ReactNode }) {
  const router = useRouter();
  const [query, setQuery] = useState('');
  const [returnTo, setReturnTo] = useState('/');
  useEffect(
    () =>
      router.subscribe('onResolved', ({ fromLocation, toLocation }) => {
        if (!isSettingsPath(toLocation.pathname)) {
          setQuery('');
        } else if (fromLocation !== undefined && !isSettingsPath(fromLocation.pathname)) {
          setReturnTo(fromLocation.href);
        }
      }),
    [router],
  );

  return <SettingsContext value={{ query, setQuery, returnTo }}>{children}</SettingsContext>;
}

/**
 * Reads the current settings search and the route to return to.
 * @returns Navigation state shared by the sidebar and settings pages.
 */
export function useSettingsNavigation() {
  return useContext(SettingsContext);
}
