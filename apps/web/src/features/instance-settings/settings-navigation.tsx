import { useRouter } from '@tanstack/react-router';
import {
  createContext,
  useContext,
  useEffect,
  useEffectEvent,
  useState,
  type ReactNode,
} from 'react';
import { isSettingsPath } from './paths';

const SettingsContext = createContext({
  query: '',
  setQuery: (_query: string): void => undefined,
  returnTo: '/',
});

/**
 * Shares settings search between the sidebar and page. Record the route that
 * led into settings, even when the user then visits a different section.
 * @param props - Signed-in workspace, and which locations belong to the
 * settings screen (every settings path by default; the shell leaves out the
 * Admin pages, which keep the main sidebar).
 * @returns The settings navigation context.
 */
export function SettingsNavigationProvider({
  children,
  isSettingsScreen = isSettingsPath,
}: {
  children: ReactNode;
  isSettingsScreen?: (pathname: string) => boolean;
}) {
  const router = useRouter();
  const [query, setQuery] = useState('');
  const [returnTo, setReturnTo] = useState('/');
  // Reads the latest predicate without resubscribing on every render.
  const inSettings = useEffectEvent((pathname: string) => isSettingsScreen(pathname));
  useEffect(
    () =>
      router.subscribe('onResolved', ({ fromLocation, toLocation }) => {
        if (!inSettings(toLocation.pathname)) {
          setQuery('');
        } else if (fromLocation !== undefined && !inSettings(fromLocation.pathname)) {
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
