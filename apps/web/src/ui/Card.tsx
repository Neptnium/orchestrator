import type { ReactNode } from 'react';
import { cx } from './cx';

/** Element a {@link Card} renders as. */
export type CardElement = 'div' | 'article' | 'section' | 'li';

/** Props of {@link Card}. */
export interface CardProps {
  /** Element to render; `div` by default (`article` for a board card, `li` in lists). */
  as?: CardElement;
  /** Show hover with the surface and a stronger edge (cards that open something). */
  interactive?: boolean;
  /** Content; padding comes from the content or `className`. */
  children: ReactNode;
  /** Extra classes. */
  className?: string;
}

/**
 * Card: surface fill, hairline border, radius 10, clipped corners.
 * Interactive cards show hover with the next surface and the line-strong
 * border; they never lift or move.
 *
 * @param props - Element, hover behaviour, content.
 * @returns The card.
 */
export function Card({ as: Element = 'div', interactive = false, children, className }: CardProps) {
  return (
    <Element
      className={cx(
        'overflow-hidden rounded-card border border-line bg-surface',
        interactive &&
          'transition-colors duration-fast ease-out hover:border-line-strong hover:bg-surface-2 motion-reduce:transition-none',
        className,
      )}
    >
      {children}
    </Element>
  );
}
