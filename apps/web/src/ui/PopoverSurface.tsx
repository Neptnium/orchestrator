import type { ComponentPropsWithRef } from 'react';
import { cx } from './cx';

/** Props of {@link PopoverSurface}: native div props. */
export type PopoverSurfaceProps = ComponentPropsWithRef<'div'>;

/**
 * The frosted popover look of SPEC.md "Tokens" (80% tint, 28px blur, hairline
 * border, 18/50 shadow, radius 12), shared by menus, popovers, hover cards and
 * tooltips. Purely visual: behaviour lives in those components.
 *
 * @param props - Native div props; size and padding come from `className`.
 * @returns The surface.
 */
export function PopoverSurface({ className, ...rest }: PopoverSurfaceProps) {
  return (
    <div
      className={cx(
        'frost rounded-popover border border-line-raised bg-popover text-ink shadow-popover',
        className,
      )}
      {...rest}
    />
  );
}
