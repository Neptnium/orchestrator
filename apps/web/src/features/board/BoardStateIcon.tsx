import { cx } from '../../ui/cx';
import { Icon } from '../../ui/Icon';
import { IdleCircle } from '../../ui/IdleCircle';
import { Spinner } from '../../ui/Spinner';
import { TONE_TEXT_CLASS, type StatusTone } from '../../ui/tone';
import type { BoardStateGlyph } from './board-state';

/** Props of {@link BoardStateIcon}. */
export interface BoardStateIconProps {
  /** Which glyph. */
  glyph: BoardStateGlyph;
  /** Hue of the state. */
  hue: StatusTone;
}

/**
 * The 14px glyph before a card's state label (V2BoardCards.html): the
 * spinner in the state's hue, the question mark (waiting on you), a check, a crossed circle,
 * the idle circle or the stopped square. Decorative: the label next to it
 * says the state.
 *
 * @param props - Glyph and hue.
 * @returns The glyph, or nothing for `none`.
 */
export function BoardStateIcon({ glyph, hue }: BoardStateIconProps) {
  const colour = cx('flex-none', TONE_TEXT_CLASS[hue]);
  switch (glyph) {
    case 'spinner':
      return <Spinner tone={hue} />;
    case 'message':
      return <Icon name="question" size={14} strokeWidth={2} className={colour} />;
    case 'check':
      return <Icon name="check" size={14} strokeWidth={2.25} className={colour} />;
    case 'cross':
      // SPEC.md has no crossed circle; the shape is V2BoardCards.html's "Failed" card.
      return (
        <svg
          width={14}
          height={14}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth={2}
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden
          focusable="false"
          className={colour}
        >
          <circle cx="12" cy="12" r="9" />
          <path d="m9 9 6 6M15 9l-6 6" />
        </svg>
      );
    case 'idle':
      return <IdleCircle />;
    case 'stopped':
      return (
        <span aria-hidden className="inline-flex size-3.5 flex-none items-center justify-center">
          <span className="size-2 rounded-[2px] border-[1.5px] border-ink-3" />
        </span>
      );
    case 'none':
      return null;
  }
}
