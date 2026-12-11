import type { ReactNode } from 'react';
import { cx } from './cx';

/** Element a {@link Card} renders as. */
export type CardElement = 'div' | 'article' | 'section' | 'li';

/** Props of {@link Card}. */
export interface CardProps {
  /** Element to render; `div` by default (`article` for a board card, `li` in lists). */
  as?: CardElement;
  /** Strengthen the border on hover (cards that open something). */
  interactive?: boolean;
  /** Content; padding comes from the content or `className`. */
  children: ReactNode;
  /** Extra classes. */
  className?: string;
}

/**
 * Card of SPEC.md: surface fill, hairline border, radius 12, clipped corners.
 * Interactive cards get the line-strong border on hover.
 *
 * @param props - Element, hover behaviour, content.
 * @returns The card.
 */
export function Card({ as: Element = 'div', interactive = false, children, className }: CardProps) {
  return (
    <Element
      className={cx(
        'overflow-hidden rounded-card border border-line bg-surface',
        interactive && 'transition-colors hover:border-line-strong motion-reduce:transition-none',
        className,
      )}
    >
      {children}
    </Element>
  );
}
