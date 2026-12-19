import { PRODUCT_VERSION } from '@app/protocol';
import type { ReactNode } from 'react';
import { ContentPanel } from '../../shell/ContentPanel';
import { TopBar } from '../../shell/TopBar';
import { useShellLayout } from '../../shell/layout';
import { Icon } from '../../ui/Icon';
import { useIsAdminPage } from '../admin-nav/admin-sections';
import { SettingsGroup } from './SettingsGroup';
import { SettingsSearchResults } from './SettingsSearchResults';
import { useSettingsNavigation } from './settings-navigation';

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
  // An Admin page keeps the main sidebar, so the top bar keeps its default
  // leading control and names the page under "Admin", as the reference does.
  const admin = useIsAdminPage();
  return (
    <>
      <TopBar
        page={{ kind: 'page' }}
        leading={isMobile || admin ? undefined : <></>}
        // No room on phones: the title and the actions come first.
        end={
          isMobile ? undefined : (
            <span className="text-meta text-ink-3">Version {PRODUCT_VERSION}</span>
          )
        }
      >
        {admin ? (
          <h1 className="flex min-w-0 items-center gap-1.5 text-[18px] font-semibold">
            <span className="flex-none font-normal text-ink-3">Admin</span>
            <Icon name="chevron-right" size={12} className="flex-none text-ink-3" />
            <span className="clip">{title}</span>
          </h1>
        ) : (
          <h1 className="text-[18px] font-semibold">Settings</h1>
        )}
      </TopBar>
      <ContentPanel className="ml-0!">
        <div className="relative min-h-0 min-w-0 flex-1 overflow-y-auto">
          <div className="flex w-full min-w-0 flex-col gap-6 px-7 py-6 mobile:px-4 mobile:py-4">
            <div className="flex flex-col gap-1.5">
              <h2 className="m-0 text-[20px]/7 font-semibold">
                {searching ? 'Search results' : title}
              </h2>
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
