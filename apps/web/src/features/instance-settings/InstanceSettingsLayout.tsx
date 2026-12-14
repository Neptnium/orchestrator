import { PRODUCT_VERSION } from '@app/protocol';
import type { ReactNode } from 'react';
import { ContentPanel } from '../../shell/ContentPanel';
import { TopBar } from '../../shell/TopBar';
import { useShellLayout } from '../../shell/layout';
import { cx } from '../../ui/cx';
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
  /** Widest the section's column may grow, in pixels: 860 by default, more for a table. */
  maxWidth?: 860 | 1120;
  /** The section's content. */
  children: ReactNode;
}

/**
 * The shared content frame for the section selected in the settings sidebar.
 * Search takes over the content area while preserving edits in the current page.
 *
 * @param props - Title, description, width and content.
 * @returns The page.
 */
export function InstanceSettingsLayout({
  title,
  description,
  groupTitle,
  maxWidth = 860,
  children,
}: InstanceSettingsLayoutProps) {
  const { isMobile } = useShellLayout();
  const { query } = useSettingsNavigation();
  const searching = query.trim().length > 0;
  return (
    <>
      <TopBar
        page={{ kind: 'page' }}
        leading={isMobile ? undefined : <></>}
        end={<span className="text-meta text-ink-3">Version {PRODUCT_VERSION}</span>}
      >
        <h1 className="text-[18px] font-semibold">Settings</h1>
      </TopBar>
      <ContentPanel className="ml-0!">
        <div className="relative min-h-0 min-w-0 flex-1 overflow-y-auto">
          <div
            className={cx(
              'mx-auto flex w-full flex-col gap-6 px-8 py-6 mobile:px-4 mobile:py-4',
              maxWidth === 860 ? 'max-w-[860px]' : 'max-w-[1120px]',
            )}
          >
            <div className="flex flex-col gap-1.5">
              <h2 className="m-0 text-[20px]/7 font-semibold">
                {searching ? 'Search results' : title}
              </h2>
              {!searching && description != null && (
                <p className="m-0 text-ink-2 [overflow-wrap:anywhere]">{description}</p>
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
