import { cx } from '../../ui/cx';
import { avatarHue, type AvatarHue } from './member-table-model';

const HUE_CLASSES: Record<AvatarHue, string> = {
  pink: 'bg-pink/20 text-pink',
  blue: 'bg-blue/20 text-blue',
  green: 'bg-green/20 text-green',
  violet: 'bg-violet/20 text-violet',
  orange: 'bg-orange/20 text-orange',
};

/**
 * A round initial avatar in a stable status hue, as in the members reference.
 *
 * @param props - The seed of the hue, the name to take the initial from, and the size.
 * @returns The decorative avatar (the row names the person).
 */
export function MemberAvatar({
  seed,
  name,
  size = 20,
  className,
}: {
  seed: string;
  name: string;
  size?: 20 | 32;
  className?: string;
}) {
  return (
    <span
      aria-hidden="true"
      className={cx(
        'inline-flex shrink-0 items-center justify-center rounded-full font-semibold',
        size === 20 ? 'size-5 text-[11px]' : 'size-8 text-[14px]',
        HUE_CLASSES[avatarHue(seed)],
        className,
      )}
    >
      {(name.trim()[0] ?? '?').toUpperCase()}
    </span>
  );
}

/**
 * The people glyph of the members header (16 px, stroke like the SPEC icons).
 *
 * @returns The decorative icon.
 */
export function PeopleIcon() {
  return (
    <svg
      width={16}
      height={16}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.4}
      strokeLinecap="round"
      aria-hidden="true"
      className="shrink-0"
    >
      <circle cx="6" cy="5.5" r="2.5" />
      <path d="M1.75 13.5c.5-2.3 2.2-3.5 4.25-3.5s3.75 1.2 4.25 3.5" />
      <path d="M10.5 3.2a2.5 2.5 0 0 1 0 4.6M12 10.3c1.2.5 2 1.6 2.25 3.2" />
    </svg>
  );
}
