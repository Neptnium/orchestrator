import { Link } from '@tanstack/react-router';
import { Icon } from '../../ui/Icon';
import { Tooltip } from '../../ui/Tooltip';

/**
 * Opens an archive from a sidebar section's hover actions.
 *
 * @param props - Archive route and accessible label.
 * @returns The icon link.
 */
export function ArchiveShortcut({
  to,
  label,
}: {
  to: '/archived' | '/projects/archived';
  label: string;
}) {
  return (
    <Tooltip content={label}>
      {(tooltip) => (
        <Link
          {...tooltip}
          to={to}
          aria-label={label}
          className="hov inline-flex size-7 items-center justify-center rounded-control text-ink-3 mobile:size-10"
        >
          <Icon name="archive" size={14} />
        </Link>
      )}
    </Tooltip>
  );
}
