import { PRODUCT_VERSION } from '@app/protocol';
import { Link, useRouterState } from '@tanstack/react-router';
import type { ReactNode } from 'react';
import { ContentPanel } from '../../shell/ContentPanel';
import { TopBar } from '../../shell/TopBar';
import { useShellLayout } from '../../shell/layout';
import { findSettingsLocation, useSettingsSections, type SettingsTab } from './sections';
import { SettingsGroup } from './SettingsGroup';
import { SettingsSearchResults } from './SettingsSearchResults';
import { useSettingsNavigation } from './settings-navigation';

const TAB =
  'hov inline-flex min-h-8 items-center rounded-nav px-2.5 text-secondary font-medium text-ink-2 no-underline mobile:min-h-10';

/**
 * The tabs of a section that groups several pages on one subject.
 * @param props - The section's name and tabs, and the open tab.
 * @returns A navigation landmark named after the section.
 */
function SectionTabs({
  label,
  tabs,
  current,
}: {
  label: string;
  tabs: readonly SettingsTab[];
  current: SettingsTab;
}) {
  return (
    <nav aria-label={`${label} tabs`} className="-mx-1 flex flex-wrap gap-1">
      {tabs.map((tab) => (
        <Link
          key={tab.path}
          to={tab.path}
          activeOptions={{ exact: true, includeSearch: false }}
          aria-current={tab.path === current.path ? 'page' : undefined}
          className={TAB}
          activeProps={{ className: 'bg-selected text-ink!' }}
        >
          {tab.label}
        </Link>
      ))}
    </nav>
  );
}

/** Props of {@link InstanceSettingsLayout}. */
export interface InstanceSettingsLayoutProps {
  /** The section's title (20px). */
  title: string;
  /** What the section is for, under the title. */
  description?: ReactNode;
  /** Title of the card for a section with a single settings editor. */
  groupTitle?: string;
  /** The section's content. */
  children: ReactNode;
}

/**
 * The shared content frame for the section selected in the settings sidebar.
 * Search takes over the content area while preserving edits in the current page.
 *
 * @remarks
 * On a page that is a tab of a section (People: Members, Teams,
 * Invitations), the heading is the section's name and the tabs follow it;
 * the page's own title is its tab's label. A page under a tab (a member's
 * page) keeps its own title.
 *
 * @param props - Title, description and content.
 * @returns The page.
 */
export function InstanceSettingsLayout({
  title,
  description,
  groupTitle,
  children,
}: InstanceSettingsLayoutProps) {
  const { isMobile } = useShellLayout();
  const { query } = useSettingsNavigation();
  const searching = query.trim().length > 0;
  const sections = useSettingsSections();
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const location = findSettingsLocation([...sections.personal, ...sections.organization], pathname);
  const tab = location?.exact === true ? location.tab : null;
  const heading = tab === null || location === null ? title : location.section.label;
  return (
    <>
      <TopBar
        page={{ kind: 'page' }}
        leading={isMobile ? undefined : <></>}
        // No room on phones: the title and the actions come first.
        end={
          isMobile ? undefined : (
            <span className="text-meta text-ink-3">Version {PRODUCT_VERSION}</span>
          )
        }
      >
        <h1 className="text-[18px] font-semibold">Settings</h1>
      </TopBar>
      <ContentPanel className="ml-0!">
        <div className="relative min-h-0 min-w-0 flex-1 overflow-y-auto">
          <div className="flex w-full min-w-0 flex-col gap-6 px-7 py-6 mobile:px-4 mobile:py-4">
            <div className="flex flex-col gap-1.5">
              <h2 className="m-0 text-[20px]/7 font-semibold">
                {searching ? 'Search results' : heading}
              </h2>
              {!searching && tab !== null && location !== null && (
                <SectionTabs label={heading} tabs={location.section.tabs} current={tab} />
              )}
              {!searching && description != null && (
                <p className="m-0 max-w-prose text-ink-2 [overflow-wrap:anywhere]">{description}</p>
              )}
            </div>
            <div className={searching ? 'hidden' : 'contents'}>
              {groupTitle === undefined ? (
                children
              ) : (
                <SettingsGroup title={groupTitle} className="py-4">
                  {children}
                </SettingsGroup>
              )}
            </div>
            {searching && <SettingsSearchResults />}
          </div>
        </div>
      </ContentPanel>
    </>
  );
}
