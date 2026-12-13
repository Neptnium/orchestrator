import {
  AGENT_ACCOUNTS_SETTINGS_PAGE_PATH,
  AUDIT_LOG_SETTINGS_PAGE_PATH,
  SOURCE_CONTROL_SETTINGS_PAGE_PATH,
} from '@app/protocol';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import type { ReactNode } from 'react';
import { ContentPanel } from '../../shell/ContentPanel';
import { TopBar } from '../../shell/TopBar';
import { useIsMobile } from '../../shell/use-is-mobile';
import { cx } from '../../ui/cx';
import { Icon, type IconName } from '../../ui/Icon';
import { SettingsNav } from '../agent-accounts/SettingsNav';
import { meQuery } from '../auth/queries';

/**
 * The sections the phone row links, as `SettingsNav` lists them: the user's
 * own, then the instance's for admins.
 *
 * @param admin - `Me.admin`; undefined from a server from before it.
 * @returns The sections, in navigation order.
 */
function phoneSections(
  admin: boolean | undefined,
): readonly { to: string; label: string; icon: IconName }[] {
  return [
    { to: AGENT_ACCOUNTS_SETTINGS_PAGE_PATH, label: 'Agent accounts', icon: 'key' },
    ...(admin === false
      ? []
      : ([
          { to: SOURCE_CONTROL_SETTINGS_PAGE_PATH, label: 'Source control', icon: 'branch' },
          { to: AUDIT_LOG_SETTINGS_PAGE_PATH, label: 'Audit log', icon: 'shield' },
        ] as const)),
  ];
}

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
 * The frame of an instance settings page (admins only), in the settings
 * modal's visual language (SPEC.md "Modal (project settings)"): "Settings"
 * in the top bar, the settings navigation on the left (`SettingsNav`,
 * 230px), the section on the right with its 20px title. On phones, where
 * `SettingsNav` is hidden, a row of the same section links sits above the
 * title.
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
  const mobile = useIsMobile();
  const { data: me } = useQuery(meQuery());
  return (
    <>
      <TopBar page={{ kind: 'page' }}>
        <h1 className="text-[18px] font-semibold">Settings</h1>
      </TopBar>
      <ContentPanel>
        {!mobile && <SettingsNav />}
        <div className="relative min-h-0 min-w-0 flex-1 overflow-y-auto">
          <div
            className={cx(
              'flex flex-col gap-[18px] px-7 pt-[22px] pb-7 mobile:px-4 mobile:pt-4 mobile:pb-6',
              maxWidth === 860 ? 'max-w-[860px]' : 'max-w-[1120px]',
            )}
          >
            {mobile && (
              <nav aria-label="Settings sections" className="flex gap-1">
                {phoneSections(me?.admin).map((section) => (
                  <Link
                    key={section.to}
                    to={section.to}
                    className="hov inline-flex min-h-10 items-center gap-2 rounded-nav px-3 text-ui text-ink-2 no-underline hover:text-ink-2"
                    activeProps={{ className: 'bg-selected text-ink!' }}
                  >
                    <Icon name={section.icon} />
                    {section.label}
                  </Link>
                ))}
              </nav>
            )}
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
