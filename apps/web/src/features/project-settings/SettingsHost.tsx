import { useBlocker, useLocation, useRouter } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'react';
import { useIsMobile } from '../../shell/use-is-mobile';
import { ConfirmDialog } from './ConfirmDialog';
import { clearSettingsRequest, useSettingsRequest } from './open-request';
import { SettingsModal } from './SettingsModal';
import {
  readSettingsSearch,
  SETTINGS_TAB_PARAM,
  settingsHref,
  shownTab,
  type SettingsLocation,
  type SettingsTab,
} from './settings-url';
import { UnsavedChanges, UnsavedChangesContext } from './unsaved-changes';

/** History index of the entry the host pushed when it opened the settings, if any. */
let pushedIndex: number | null = null;

/**
 * Joins labels for a sentence ("Setup and Cleanup", "A, B and C").
 *
 * @param labels - The labels.
 * @returns The joined text.
 */
function joinLabels(labels: readonly string[]): string {
  if (labels.length <= 1) return labels[0] ?? 'this tab';
  return `${labels.slice(0, -1).join(', ')} and ${labels.at(-1) ?? ''}`;
}

/**
 * Dialog host of the project settings, mounted once in the signed-in layout.
 * The modal is open while the URL has `?settings=<projectId>` (and shows
 * `settingsTab`), over whatever page is behind. Opening pushes a history
 * entry, switching tabs replaces it, and closing goes back to the entry
 * before it (or drops the parameters when the page was loaded with them).
 * Any navigation that would drop unsaved edits (closing, another tab, Back,
 * another page's link, a reload) asks first.
 *
 * @returns The modal and its confirmation, or nothing while closed.
 */
export function SettingsHost() {
  const router = useRouter();
  const location = useLocation();
  const request = useSettingsRequest();
  const mobile = useIsMobile();
  const mobileRef = useRef(mobile);
  useEffect(() => {
    mobileRef.current = mobile;
  }, [mobile]);
  const open = readSettingsSearch(location.search);
  // Editors register while mounted and unregister when they unmount (another
  // tab, another project, the modal closing), so one registry serves them all.
  const [registry] = useState(() => new UnsavedChanges());

  const blocker = useBlocker({
    shouldBlockFn: ({ current, next }) => {
      if (!registry.any()) return false;
      const from = readSettingsSearch(current.search);
      if (from === null) return false;
      const to = readSettingsSearch(next.search);
      if (to === null || to.projectId !== from.projectId) return true;
      return shownTab(to, mobileRef.current) !== shownTab(from, mobileRef.current);
    },
    enableBeforeUnload: () => registry.any(),
    withResolver: true,
  });

  // Leaving the shell (logging out) forgets a request not yet handled.
  useEffect(() => clearSettingsRequest, []);

  useEffect(() => {
    if (request === null) return;
    clearSettingsRequest();
    const tab = request.tab ?? (mobile ? null : 'general');
    const href = settingsHref(router.state.location, { ...request, tab });
    void router.navigate({ href }).then(() => {
      pushedIndex = router.history.location.state.__TSR_index;
    });
  }, [mobile, request, router]);

  useEffect(() => {
    const current = readSettingsSearch(location.search);
    if (current === null) return;
    // An old tab id (a link from before the tabs were merged) is rewritten
    // to the tab that now holds its settings.
    const written = (location.search as Readonly<Record<string, unknown>>)[SETTINGS_TAB_PARAM];
    const renamed = current.tab !== null && written !== current.tab;
    if (!renamed && (mobile || current.tab !== null)) return;
    const href = settingsHref(location, { ...current, tab: current.tab ?? 'general' });
    void router.navigate({ href, replace: true });
  }, [location, mobile, router]);

  if (open === null) return null;

  const go = (next: SettingsLocation | null): void => {
    void router.navigate({ href: settingsHref(location, next), replace: true });
  };
  const selectTab = (tab: SettingsTab | null): void => {
    go({ projectId: open.projectId, tab });
  };
  const close = (): void => {
    // Back to the page the settings were opened from, unless the user arrived
    // with the parameters (a link, a reload): then there is nothing to go back to.
    if (pushedIndex !== null && pushedIndex === router.history.location.state.__TSR_index) {
      router.history.back();
      return;
    }
    go(null);
  };

  return (
    <UnsavedChangesContext value={registry}>
      <SettingsModal
        key={open.projectId}
        projectId={open.projectId}
        tab={shownTab(open, mobile)}
        mobile={mobile}
        tabHref={(tab) => settingsHref(location, { projectId: open.projectId, tab })}
        onSelectTab={selectTab}
        onClose={close}
      />
      <ConfirmDialog
        open={blocker.status === 'blocked'}
        title="Discard unsaved changes?"
        description={`Your changes to ${joinLabels(registry.labels())} are not saved. Leaving now loses them.`}
        cancelLabel="Keep editing"
        confirmLabel="Discard changes"
        destructive
        onConfirm={() => {
          blocker.proceed?.();
        }}
        onClose={() => {
          blocker.reset?.();
        }}
      />
    </UnsavedChangesContext>
  );
}
