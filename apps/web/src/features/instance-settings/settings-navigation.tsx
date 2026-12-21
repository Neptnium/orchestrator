import { useRouter } from '@tanstack/react-router';
import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { isSettingsPath } from './paths';

const SettingsContext = createContext({
  query: '',
  setQuery: (_query: string): void => undefined,
  returnTo: '/',
});

/** Open layers that own Escape: dialogs (modals, popovers, drawer, sheet), menus and listboxes. */
const ESCAPE_OWNERS = '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]';

/**
 * Whether Escape belongs to the element that has focus: a text field, a
 * select or editable content (Escape clears a search field, for instance).
 * @param target - The keydown event's target.
 * @returns True for a field.
 */
function isField(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName);
}

/**
 * Shares settings search between the sidebar and page. Record the route that
 * led into settings, even when the user then visits a different section, and
 * leave Settings for it on Escape, as the Back button does.
 *
 * @remarks
 * Every `/settings` page is the settings screen, whatever section it is
 * (personal, organization or instance), so moving between sections never
 * changes the place Back and Escape return to.
 *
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
  useEffect(() => {
    // On `window`, so it runs after every layer's own Escape handler (they
    // listen on `document` or on their element and call preventDefault).
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
      if (!isSettingsPath(router.state.location.pathname)) return;
      if (isField(event.target) || document.querySelector(ESCAPE_OWNERS) !== null) return;
      event.preventDefault();
      void router.navigate({ href: returnTo, replace: true });
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [router, returnTo]);

  return <SettingsContext value={{ query, setQuery, returnTo }}>{children}</SettingsContext>;
}

/**
 * Reads the current settings search and the route to return to.
 * @returns Navigation state shared by the sidebar and settings pages.
 */
export function useSettingsNavigation() {
  return useContext(SettingsContext);
}
