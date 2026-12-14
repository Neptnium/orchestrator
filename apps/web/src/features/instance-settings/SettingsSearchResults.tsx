import { Link } from '@tanstack/react-router';
import { Icon } from '../../ui/Icon';
import { matchSettings, useSettingsSections } from './sections';
import { SettingsGroup } from './SettingsGroup';
import { useSettingsNavigation } from './settings-navigation';

/**
 * Lists matching settings rows across the sections this user can open.
 * @returns The search results, linking to their settings pages.
 */
export function SettingsSearchResults() {
  const { query, setQuery } = useSettingsNavigation();
  const { personal, organization } = useSettingsSections();
  const matches = [...personal, ...organization].flatMap((entry) => {
    const { section, rows } = matchSettings(entry, query);
    return section || rows.length > 0 ? [{ ...entry, matches: section ? entry.rows : rows }] : [];
  });

  if (matches.length === 0)
    return (
      <p role="status" className="m-0 text-ink-3">
        No matching settings.
      </p>
    );

  return (
    <>
      {matches.map(({ path, label, matches: rows }) => (
        <SettingsGroup key={path} title={label}>
          {(rows.length === 0 ? [label] : rows).map((row) => (
            <Link
              key={row}
              to={path}
              className="hov flex min-h-14 items-center justify-between gap-4 border-b border-line px-2.5 py-2.5 text-ui text-ink"
              onClick={() => {
                setQuery('');
              }}
            >
              {row}
              <Icon name="arrow-right" className="shrink-0 text-ink-3" />
            </Link>
          ))}
        </SettingsGroup>
      ))}
    </>
  );
}
