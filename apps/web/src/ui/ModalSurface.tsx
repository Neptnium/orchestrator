import type { ComponentPropsWithRef } from 'react';
import { cx } from './cx';

/** Props of {@link ModalSurface}: native div props. */
export type ModalSurfaceProps = ComponentPropsWithRef<'div'>;

/**
 * The frosted dialog look of SPEC.md "Tokens" (92% tint, 28px blur, hairline
 * border, 30/80 shadow, radius 16). Purely visual: `Modal` adds the veil,
 * focus trap and dismissal.
 *
 * @param props - Native div props; size and padding come from `className`.
 * @returns The surface.
 */
export function ModalSurface({ className, ...rest }: ModalSurfaceProps) {
  return (
    <div
      className={cx(
        'frost rounded-modal border border-line-raised bg-modal text-ink shadow-modal',
        className,
      )}
      {...rest}
    />
  );
}
