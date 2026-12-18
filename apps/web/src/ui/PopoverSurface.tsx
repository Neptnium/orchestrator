import type { ComponentPropsWithRef } from 'react';
import { cx } from './cx';

/** Props of {@link PopoverSurface}: native div props. */
export type PopoverSurfaceProps = ComponentPropsWithRef<'div'>;

/**
 * The transient-layer look (docs/design/v2/DESIGN-LANGUAGE.md, "Overlays"):
 * one opaque elevated surface with a faint edge, a soft shadow and the overlay
 * radius (its rows' corner plus 4px of padding), opening with a short fade
 * and scale from 0.98. Shared by menus, popovers and hover cards. Purely
 * visual: behaviour lives in those components.
 *
 * @param props - Native div props; size and padding come from `className`.
 * @returns The surface.
 */
export function PopoverSurface({ className, ...rest }: PopoverSurfaceProps) {
  return (
    <div
      className={cx(
        'animate-popover-in rounded-popover border border-line-raised bg-popover text-ink shadow-popover',
        className,
      )}
      {...rest}
    />
  );
}
