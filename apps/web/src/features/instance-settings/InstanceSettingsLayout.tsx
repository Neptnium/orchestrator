import { PRODUCT_VERSION } from '@app/protocol';
import type { ReactNode } from 'react';
import { ContentPanel } from '../../shell/ContentPanel';
import { TopBar } from '../../shell/TopBar';
import { cx } from '../../ui/cx';
import { SettingsNav } from '../agent-accounts/SettingsNav';

/** Props of {@link InstanceSettingsLayout}. */
export interface InstanceSettingsLayoutProps {
  /** The section's title (20px). */
  title: string;
  /** What the section is for, under the title. */
  description: ReactNode;
  /** Widest the section's column may grow, in pixels: 860 by default, more for a table. */
  maxWidth?: 860 | 1120;
  /** The section's content. */
  children: ReactNode;
}

/**
 * The shared frame of personal, organization and instance settings, in the settings
 * modal's visual language (SPEC.md "Modal (project settings)"): "Settings"
 * in the top bar, the settings navigation ({@link SettingsNav}: 230px on the
 * left, a row of tabs across the top on phones), the section on the right
 * with its 20px title.
 *
 * @param props - Title, description, width and content.
 * @returns The page.
 */
export function InstanceSettingsLayout({
  title,
  description,
  maxWidth = 860,
  children,
}: InstanceSettingsLayoutProps) {
  return (
    <>
      <TopBar
        page={{ kind: 'page' }}
        end={<span className="text-meta text-ink-3">Version {PRODUCT_VERSION}</span>}
      >
        <h1 className="text-[18px] font-semibold">Settings</h1>
      </TopBar>
      <ContentPanel className="mobile:flex-col">
        <SettingsNav />
        <div className="relative min-h-0 min-w-0 flex-1 overflow-y-auto">
          <div
            className={cx(
              'flex flex-col gap-[18px] px-7 pt-[22px] pb-7 mobile:px-4 mobile:pt-4 mobile:pb-6',
              maxWidth === 860 ? 'max-w-[860px]' : 'max-w-[1120px]',
            )}
          >
            <div className="flex flex-col gap-1.5">
              <h2 className="m-0 text-[20px]/7 font-semibold">{title}</h2>
              {description != null && (
                <p className="m-0 text-ink-2 [overflow-wrap:anywhere]">{description}</p>
              )}
            </div>
            {children}
          </div>
        </div>
      </ContentPanel>
    </>
  );
}
