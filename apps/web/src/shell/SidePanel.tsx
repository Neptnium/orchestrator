import { useSessionAccess } from '../lib/session-access';
import { useId, type RefObject } from 'react';
import { cx } from '../ui/cx';
import { IconButton } from '../ui/IconButton';
import { SegmentedControl } from '../ui/SegmentedControl';
import { Tooltip } from '../ui/Tooltip';
import { useShellExtensions, type SidePanelTab, type SidePanelTabBadge } from './extensions';
import { useShellLayout } from './layout';
import { Sheet } from './Sheet';

/** Id of the desktop side panel, for the top-bar switches' `aria-controls`. */
export const SIDE_PANEL_ID = 'shell-side-panel';

/** The side panel's tabs and the chosen one. */
export interface SidePanelTabs {
  /** Registered tabs, in order. */
  tabs: readonly SidePanelTab[];
  /** The chosen tab (the last one picked, else the first), or undefined when none is registered. */
  active: SidePanelTab | undefined;
}

/**
 * The registered side panel tabs and the one to show.
 *
 * @returns Tabs and active tab.
 */
export function useSidePanelTabs(): SidePanelTabs {
  const { sidePanelTabs } = useShellExtensions();
  const access = useSessionAccess();
  const allowedTabs = sidePanelTabs.filter(
    ({ permission }) => permission === undefined || access(permission) === null,
  );
  const { panelTab } = useShellLayout();
  return {
    tabs: allowedTabs,
    active: allowedTabs.find((tab) => tab.id === panelTab) ?? allowedTabs[0],
  };
}

/**
 * Badge hook of a tab without one.
 *
 * @returns Null.
 */
function useNoBadge(): SidePanelTabBadge | null {
  return null;
}

/** Props of {@link TabSwitch}. */
interface TabSwitchProps {
  /** The tab. */
  tab: SidePanelTab;
  /** Session of the page. */
  sessionId: string;
  /** Whether the tab is the one shown. */
  shown: boolean;
  /** `aria-controls` of the switch. */
  controls: string | undefined;
  /** `aria-haspopup` of the switch. */
  popup: 'dialog' | undefined;
  /** Called on press. */
  onPress: () => void;
}

/**
 * One top-bar switch of a side panel tab, with the tab's count badge.
 *
 * @param props - See {@link TabSwitchProps}.
 * @returns The switch.
 */
function TabSwitch({ tab, sessionId, shown, controls, popup, onPress }: TabSwitchProps) {
  const useBadge = tab.useBadge ?? useNoBadge;
  const badge = useBadge(sessionId);
  return (
    <Tooltip content={tab.label}>
      {(tooltip) => (
        <IconButton
          {...tooltip}
          icon={tab.icon}
          label={tab.label}
          count={badge?.count}
          countLabel={badge?.description}
          pressed={shown}
          aria-controls={controls}
          aria-haspopup={popup}
          onClick={onPress}
        />
      )}
    </Tooltip>
  );
}

/** Props of {@link SidePanelSwitches}. */
export interface SidePanelSwitchesProps {
  /** Session of the page, for the tabs' badges and toolbar. */
  sessionId: string;
}

/**
 * Desktop top-bar controls of the side panel (SPEC.md "Top bar", session
 * pages): one switch per registered tab (pressed when it is shown; pressing
 * the shown one closes the panel), the shown tab's toolbar while the panel is
 * beside the chat, then, 16px apart, the panel toggle. They drive the inline
 * panel when it fits beside the chat, else the sheet.
 *
 * @param props - Session id.
 * @returns The controls, or nothing when no tab is registered.
 */
export function SidePanelSwitches({ sessionId }: SidePanelSwitchesProps) {
  const { panelInline, panelOpen, setPanelOpen, sheetOpen, setSheetOpen, setPanelTab } =
    useShellLayout();
  const { tabs, active } = useSidePanelTabs();
  if (active === undefined) return null;
  const open = panelInline ? panelOpen : sheetOpen;
  const setOpen = panelInline ? setPanelOpen : setSheetOpen;
  const controls = panelInline && open ? SIDE_PANEL_ID : undefined;
  const popup = panelInline ? undefined : 'dialog';
  const toggleLabel = open ? 'Hide side panel' : 'Show side panel';
  const { Toolbar } = active;
  return (
    <div className="flex items-center gap-4">
      <div role="group" aria-label="Side panel view" className="flex items-center gap-0.5">
        {tabs.map((tab) => {
          const shown = open && tab.id === active.id;
          return (
            <TabSwitch
              key={tab.id}
              tab={tab}
              sessionId={sessionId}
              shown={shown}
              controls={controls}
              popup={popup}
              onPress={() => {
                setPanelTab(tab.id);
                setOpen(!shown);
              }}
            />
          );
        })}
      </div>
      {panelInline && open && Toolbar !== undefined && (
        <Toolbar sessionId={sessionId} placement="top-bar" />
      )}
      <Tooltip content={toggleLabel}>
        {(tooltip) => (
          <IconButton
            {...tooltip}
            icon="panel-right"
            label="Side panel"
            pressed={open}
            aria-controls={controls}
            aria-haspopup={popup}
            onClick={() => {
              setOpen(!open);
            }}
          />
        )}
      </Tooltip>
    </div>
  );
}

/** Props of {@link SidePanel}. */
export interface SidePanelProps {
  /** Session the panel shows. */
  sessionId: string;
}

/**
 * Desktop side panel of SPEC.md: a 400px column at the right of the content
 * panel, after a vertical hairline, showing the chosen tab. Only when it fits
 * beside a usable chat column (else the switches open the sheet) and is open.
 *
 * @param props - Session id.
 * @returns The `aside` landmark, or nothing.
 */
export function SidePanel({ sessionId }: SidePanelProps) {
  const { panelInline, panelOpen } = useShellLayout();
  const { active } = useSidePanelTabs();
  if (!panelInline || !panelOpen || active === undefined) return null;
  const { Component } = active;
  return (
    <aside
      id={SIDE_PANEL_ID}
      aria-label={active.label}
      className={cx(
        'flex min-w-0 flex-none flex-col border-l border-line bg-white/[0.015]',
        active.wide === true ? 'w-[52%]' : 'w-side-panel',
        active.fill === true ? 'min-h-0 overflow-hidden' : 'overflow-y-auto px-5 pt-[18px] pb-6',
      )}
    >
      <Component sessionId={sessionId} />
    </aside>
  );
}

/** Props of {@link SidePanelSheet}. */
export interface SidePanelSheetProps {
  /** Session the panel shows. */
  sessionId: string;
  /** Element to focus on close when nothing had focus before (the phone's panel button). */
  returnFocusRef?: RefObject<HTMLElement | null>;
}

/**
 * The side panel as a sheet (V2MobilePanel.html), on phones and in windows
 * too narrow for the panel beside the chat: a bottom sheet with a 44px tab
 * bar over the chosen tab's content. Open state from the shell layout.
 *
 * @param props - Session id and focus fallback.
 * @returns The sheet, or nothing while the panel fits inline.
 */
export function SidePanelSheet({ sessionId, returnFocusRef }: SidePanelSheetProps) {
  const { panelInline, sheetOpen, setSheetOpen, setPanelTab } = useShellLayout();
  const { tabs, active } = useSidePanelTabs();
  const panelId = useId();
  if (panelInline || active === undefined) return null;
  const { Component, Toolbar } = active;
  const close = (): void => {
    setSheetOpen(false);
  };
  return (
    <Sheet open={sheetOpen} onClose={close} label="Session panel" returnFocusRef={returnFocusRef}>
      <div className="flex-none px-4 pb-3">
        <SegmentedControl
          label="Panel"
          options={tabs.map((tab) => ({ value: tab.id, label: tab.label, panelId }))}
          value={active.id}
          onChange={setPanelTab}
          className="grid! w-full grid-flow-col auto-cols-[minmax(0,1fr)] rounded-card [&>button]:h-11 [&>button]:rounded-[9px]"
        />
      </div>
      {Toolbar !== undefined && (
        <div className="flex-none px-4 pb-1">
          <Toolbar sessionId={sessionId} placement="sheet" />
        </div>
      )}
      <div
        id={panelId}
        role="tabpanel"
        aria-label={active.label}
        className={cx(
          'min-h-0 flex-1',
          active.fill === true ? 'flex flex-col overflow-hidden' : 'overflow-y-auto px-4 pt-3 pb-6',
        )}
      >
        <Component sessionId={sessionId} />
      </div>
    </Sheet>
  );
}
