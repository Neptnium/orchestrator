import type { ReactNode } from 'react';
import { ContentPanel } from '../../shell/ContentPanel';
import { TopBar } from '../../shell/TopBar';
import { SettingsNav } from '../agent-accounts/SettingsNav';

interface InstanceSettingsLayoutProps {
  title: string;
  description: string;
  children: ReactNode;
}

/**
 * The instance settings shell, including section navigation on narrow screens.
 * @param props - Section heading, description and content.
 * @returns The settings page.
 */
export function InstanceSettingsLayout({
  title,
  description,
  children,
}: InstanceSettingsLayoutProps) {
  return (
    <>
      <TopBar page={{ kind: 'page' }}>
        <h1 className="text-[18px] font-semibold">Settings</h1>
      </TopBar>
      <ContentPanel className="mobile:flex-col">
        <SettingsNav />
        <div className="relative min-h-0 min-w-0 flex-1 overflow-y-auto">
          <div className="flex max-w-[860px] flex-col gap-[18px] px-7 pt-[22px] pb-7 mobile:px-4 mobile:pt-4 mobile:pb-6">
            <div className="flex flex-col gap-1.5">
              <h2 className="m-0 text-[20px]/7 font-semibold">{title}</h2>
              <p className="m-0 text-ink-2">{description}</p>
            </div>
            {children}
          </div>
        </div>
      </ContentPanel>
    </>
  );
}
