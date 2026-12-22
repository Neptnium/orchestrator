import { reloadForNewVersion, useNewVersionAvailable } from '../../lib/web-build';
import { Button } from '../../ui/Button';
import { cx } from '../../ui/cx';
import { Icon } from '../../ui/Icon';

/**
 * The quiet banner shown once the server runs a newer build of the web app
 * than this tab: "A new version is available." and a Reload button. It
 * never reloads by itself (a message being written would be lost) and
 * cannot be dismissed; it goes with the reload onto the new build.
 *
 * @param props - Whether the banner is in the phone layout.
 * @returns The banner, or nothing while this tab runs the served build.
 */
export function NewVersionBanner({ compact }: { compact: boolean }) {
  const available = useNewVersionAvailable();
  if (!available) return null;
  return (
    <section
      aria-label="New version"
      className={cx(
        'flex flex-none flex-wrap items-center gap-x-3 gap-y-2 border border-line bg-surface-2 text-ink',
        compact ? 'mx-2 mt-2 rounded-card px-3 py-2.5' : 'mx-3 mb-2 rounded-card px-4 py-2',
      )}
    >
      <Icon name="refresh" size={16} className="flex-none text-ink-3" />
      <p role="status" className="m-0 min-w-0 flex-1 text-ui break-words">
        A new version is available.
      </p>
      <Button
        touchTarget
        variant="secondary"
        icon="refresh"
        className={compact ? 'w-full justify-center' : undefined}
        onClick={reloadForNewVersion}
      >
        Reload
      </Button>
    </section>
  );
}
