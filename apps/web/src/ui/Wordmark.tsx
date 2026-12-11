import { APP_DISPLAY_NAME } from '@app/protocol';
import { BrandGlyph } from './BrandGlyph';
import { cx } from './cx';

/** Props of {@link Wordmark}. */
export interface WordmarkProps {
  /** Extra classes on the wrapper. */
  className?: string;
}

/**
 * The glyph followed by the product name (15px, 600), as in the sidebar header.
 * The name is `APP_DISPLAY_NAME`, so a rename needs no change here.
 *
 * @param props - Extra classes.
 * @returns The wordmark.
 */
export function Wordmark({ className }: WordmarkProps) {
  return (
    <span className={cx('inline-flex items-center gap-2.5 text-ink', className)}>
      <BrandGlyph />
      <span className="text-[15px] font-semibold">{APP_DISPLAY_NAME}</span>
    </span>
  );
}
