import {
  AGENT_ACCOUNTS_SETTINGS_PAGE_PATH,
  AUDIT_LOG_SETTINGS_PAGE_PATH,
  PERSONAL_TOKENS_SETTINGS_PAGE_PATH,
  SOURCE_CONTROL_SETTINGS_PAGE_PATH,
  SSO_SETTINGS_PAGE_PATH,
} from '@app/protocol';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Icon, type IconName } from '../../ui/Icon';
import { meQuery } from '../auth/queries';

/** Classes of a section link, as the settings modal's nav items (SPEC.md "Modal (project settings)"). */
const LINK_CLASS =
  'hov flex h-[34px] w-full flex-none items-center gap-2.5 rounded-nav px-2.5 text-ui text-ink-2 no-underline hover:text-ink-2 mobile:h-10 mobile:w-auto';

/**
 * One section link of the settings navigation.
 *
 * @param props - Destination, icon and text.
 * @returns The link, selected on its page.
 */
function SectionLink({ to, icon, label }: { to: string; icon: IconName; label: string }) {
  return (
    <Link to={to} className={LINK_CLASS} activeProps={{ className: 'bg-selected text-ink!' }}>
      <Icon name={icon} />
      <span className="flex-1 whitespace-nowrap">{label}</span>
    </Link>
  );
}

/**
 * The navigation of the settings pages (230px on the left; on phones a row of
 * tabs across the top, without the group labels, so the page's panel stacks:
 * `mobile:flex-col`): the user's own settings ("Agent accounts", "Tokens"),
 * then, for admins, the instance's ("Source control", "Audit log", "Single
 * sign-on", "Model routing"). An account that is not an admin does not see the
 * instance's sections.
 *
 * @returns The navigation.
 */
export function SettingsNav() {
  const { data: me } = useQuery(meQuery());
  return (
    <nav
      aria-label="Settings sections"
      className="flex w-[230px] flex-none flex-col gap-0.5 border-r border-line bg-white/2 px-2.5 py-3.5 mobile:w-full mobile:flex-row mobile:gap-1 mobile:overflow-x-auto mobile:border-r-0 mobile:border-b mobile:px-3 mobile:py-2"
    >
      <div className="px-2.5 pt-0.5 pb-2 text-meta text-ink-3 mobile:hidden">Your settings</div>
      <SectionLink to={AGENT_ACCOUNTS_SETTINGS_PAGE_PATH} icon="key" label="Agent accounts" />
      <SectionLink to={PERSONAL_TOKENS_SETTINGS_PAGE_PATH} icon="terminal" label="Tokens" />
      {me?.admin === false ? null : (
        <>
          <div className="px-2.5 pt-4 pb-2 text-meta text-ink-3 mobile:hidden">
            Instance settings
          </div>
          <SectionLink
            to={SOURCE_CONTROL_SETTINGS_PAGE_PATH}
            icon="branch"
            label="Source control"
          />
          <SectionLink to={AUDIT_LOG_SETTINGS_PAGE_PATH} icon="shield" label="Audit log" />
          <SectionLink to={SSO_SETTINGS_PAGE_PATH} icon="shield" label="Single sign-on" />
          {me?.admin === true && (
            <SectionLink to="/settings/model-routing" icon="globe" label="Model routing" />
          )}
        </>
      )}
    </nav>
  );
}
