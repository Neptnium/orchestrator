import { cx } from '../../../ui/cx';

/**
 * Initials avatar shared by the transcript and the People section.
 * @param props - Display name and avatar size.
 * @returns A decorative avatar alongside the person's visible name.
 */
export function PersonAvatar({ name, small = false }: { name: string; small?: boolean }) {
  const initials = name
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((part) => Array.from(part)[0])
    .join('');
  return (
    <span
      aria-hidden="true"
      className={cx(
        'grid shrink-0 place-items-center rounded-full bg-surface-2 font-semibold text-ink-2',
        small ? 'size-5 text-meta' : 'size-6 text-meta',
      )}
    >
      {initials.toLocaleUpperCase() || '?'}
    </span>
  );
}
