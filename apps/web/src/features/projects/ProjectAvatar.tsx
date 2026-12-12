import type { Project } from '@app/protocol';
import { cx } from '../../ui/cx';

/** Box and letter sizes of each avatar size. */
const SIZES = {
  18: 'size-[18px] rounded-[5px] text-[11px]/[18px]',
  20: 'size-5 rounded-[5px] text-[12px]/5',
  28: 'size-7 rounded-[7px] text-[15px]/7',
} as const;

/** Props of {@link ProjectAvatar}. */
export interface ProjectAvatarProps {
  /** The project's colour and initial. */
  project: Pick<Project, 'color' | 'initial'>;
  /** Size in pixels: 18 in the sidebar, 20 in the phone header, 28 in dialogs. */
  size?: keyof typeof SIZES;
  /** Extra classes. */
  className?: string;
}

/**
 * A project's avatar (SPEC.md "Sidebar", project row): a rounded tile in the
 * project's colour with its initial in white. Decorative: the project's name
 * is always next to it.
 *
 * @param props - Colour, initial, size.
 * @returns The tile.
 */
export function ProjectAvatar({ project, size = 18, className }: ProjectAvatarProps) {
  return (
    <span
      aria-hidden="true"
      style={{ backgroundColor: project.color }}
      className={cx(
        'inline-block flex-none text-center font-semibold text-white',
        SIZES[size],
        className,
      )}
    >
      {project.initial}
    </span>
  );
}
