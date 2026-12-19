import type { ComponentPropsWithRef } from 'react';
import { cx } from './cx';

/** Props of {@link ModalSurface}: native div props. */
export type ModalSurfaceProps = ComponentPropsWithRef<'div'>;

/**
 * The dialog frame (docs/design/v2/DESIGN-LANGUAGE.md, "Dialogs"): the
 * menus' opaque surface, a faint edge, the modal shadow and a 14px corner,
 * opening from 0.98 to 1. Purely visual: `Modal` adds the veil, focus trap
 * and dismissal.
 *
 * @param props - Native div props; size and padding come from `className`.
 * @returns The surface.
 */
export function ModalSurface({ className, ...rest }: ModalSurfaceProps) {
  return (
    <div
      className={cx(
        'animate-modal-in rounded-modal border border-line-raised bg-modal text-ink shadow-modal',
        className,
      )}
      {...rest}
    />
  );
}
