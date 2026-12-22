import { reloadForNewVersion } from '../lib/web-build';
import { Button } from '../ui/Button';
import { cx } from '../ui/cx';
import { Icon } from '../ui/Icon';

/**
 * The quiet notice shown once the server runs another build of the web app
 * than this tab: "The app was updated. Reload this tab." and a Reload
 * button. It says nothing of which build is newer: during an update with
 * several servers, two builds can answer in turn. It
 * never reloads by itself (a message being written would be lost) and
 * cannot be dismissed; it goes with the reload onto the new build.
 *
 * @param props - Whether it is drawn in the phone layout, and extra classes
 *   for its placement.
 * @returns The notice.
 */
export function NewVersionNotice({ compact, className }: { compact: boolean; className?: string }) {
  return (
    <section
      aria-label="App updated"
      className={cx(
        'flex flex-none flex-wrap items-center gap-x-3 gap-y-2 rounded-card border border-line bg-surface-2 text-ink',
        compact ? 'px-3 py-2.5' : 'px-4 py-2',
        className,
      )}
    >
      <Icon name="refresh" size={16} className="flex-none text-ink-3" />
      <p role="status" className="m-0 min-w-0 flex-1 text-ui break-words">
        The app was updated. Reload this tab.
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
