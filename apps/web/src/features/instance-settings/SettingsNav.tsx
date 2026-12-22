import { Link, useNavigate, useRouterState } from '@tanstack/react-router';
import { useShellLayout } from '../../shell/layout';
import { cx } from '../../ui/cx';
import { Icon } from '../../ui/Icon';
import { IconButton } from '../../ui/IconButton';
import {
  findSettingsLocation,
  matchSettings,
  SETTINGS_GROUPS,
  useSettingsSections,
  type SettingsSection,
} from './sections';
import { useSettingsNavigation } from './settings-navigation';

const NAV_ITEM =
  'hov flex min-h-8 w-full flex-none items-center gap-2 rounded-nav px-2.5 text-secondary font-medium text-ink-2 no-underline mobile:min-h-11';

/**
 * The settings sidebar, placed in the navigation drawer on phones. It stays
 * on screen for every settings page, personal, organization or instance.
 * A section with tabs stays current on each of them.
 * @returns The search, the available sections in their groups (Personal,
 * Organization, Instance) and the Back control.
 */
export function SettingsNav() {
  const { query, setQuery, returnTo } = useSettingsNavigation();
  const { isMobile, setDrawerOpen } = useShellLayout();
  const navigate = useNavigate();
  const sections = useSettingsSections();
  const matches = (entry: SettingsSection) => {
    const { section, rows } = matchSettings(entry, query);
    return section || rows.length > 0;
  };
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const all = [...sections.personal, ...sections.organization];
  // A section is current on each of its pages (its tabs) and on the pages
  // under them (a member's page under People), whatever the query string
  // (`?member=` on Usage), but a parent of other pages (Account, General)
  // only on its own page.
  const current = findSettingsLocation(all, pathname)?.section;
  const visible = all.filter(matches);
  const groups = SETTINGS_GROUPS.map(({ id, label }) => ({
    label,
    entries: visible.filter(({ group }) => group === id),
  })).filter(({ entries }) => entries.length > 0);

  return (
    <nav aria-label="Settings sections" className="flex h-full min-h-0 flex-col gap-3 px-3 py-2.5">
      <div className="flex flex-none items-center gap-1">
        <label className="flex h-[34px] min-w-0 flex-1 items-center gap-2 rounded-control border border-line bg-surface px-2.5 text-ink-3 focus-within:border-line-strong mobile:h-11">
          <Icon name="search" className="shrink-0" />
          <input
            type="search"
            aria-label="Search settings"
            placeholder="Search settings"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
            }}
            className="min-w-0 flex-1 bg-transparent text-ui text-ink outline-none placeholder:text-ink-3"
          />
        </label>
        {isMobile && (
          <IconButton
            icon="x"
            label="Close settings navigation"
            onClick={() => {
              setDrawerOpen(false);
            }}
          />
        )}
      </div>
      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto">
        {groups.map(({ label, entries }) => (
          <div key={label} role="group" aria-label={label} className="flex flex-col gap-0.5">
            <div className="px-2.5 pb-1 text-meta text-ink-3">{label}</div>
            {entries.map(({ path, icon, label: name }) => (
              <Link
                key={path}
                to={path}
                activeOptions={{ exact: true, includeSearch: false }}
                aria-current={current?.path === path ? 'page' : undefined}
                className={cx(NAV_ITEM, current?.path === path && 'bg-selected text-ink!')}
                onClick={() => {
                  setQuery('');
                }}
              >
                <Icon name={icon} size={14} className="shrink-0" />
                <span className="clip">{name}</span>
              </Link>
            ))}
          </div>
        ))}
        {groups.length === 0 && (
          <p className="m-0 px-2.5 text-secondary text-ink-3">No matching sections.</p>
        )}
      </div>
      <button
        type="button"
        className={NAV_ITEM}
        onClick={() => {
          void navigate({ href: returnTo, replace: true });
        }}
      >
        <Icon name="arrow-left" size={14} />
        Back
      </button>
    </nav>
  );
}
