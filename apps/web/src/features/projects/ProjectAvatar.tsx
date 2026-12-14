import type { Project } from '@app/protocol';
import { useState } from 'react';
import { cx } from '../../ui/cx';

/** Box and letter sizes of each avatar size. */
const SIZES = {
  18: 'size-[18px] rounded-[5px] text-[11px]/[18px]',
  20: 'size-5 rounded-[5px] text-[12px]/5',
  28: 'size-7 rounded-[7px] text-[15px]/7',
} as const;

/** Props of {@link ProjectAvatar}. */
export interface ProjectAvatarProps {
  /** The project's owner avatar and fallback colour and initial. */
  project: Pick<Project, 'color' | 'initial' | 'repositoryAvatar'>;
  /** Size in pixels: 18 in the sidebar, 20 in the phone header, 28 in dialogs. */
  size?: keyof typeof SIZES;
  /** Extra classes. */
  className?: string;
}

/**
 * A decorative project avatar, falling back to the project's coloured initial.
 *
 * @param props - The project, size and optional classes.
 * @returns The tile.
 */
export function ProjectAvatar({ project, size = 18, className }: ProjectAvatarProps) {
  const url = project.repositoryAvatar?.enabled ? project.repositoryAvatar.url : null;
  return (
    <span
      aria-hidden="true"
      style={{ backgroundColor: project.color }}
      className={cx(
        'inline-block flex-none overflow-hidden text-center font-semibold text-white',
        SIZES[size],
        className,
      )}
    >
      {url ? <OwnerImage key={url} url={url} initial={project.initial} /> : project.initial}
    </span>
  );
}

function OwnerImage({ url, initial }: { url: string; initial: string }) {
  const [failed, setFailed] = useState(false);
  return failed ? (
    initial
  ) : (
    <img
      alt=""
      src={url}
      className="block size-full object-cover"
      onError={() => {
        setFailed(true);
      }}
    />
  );
}
