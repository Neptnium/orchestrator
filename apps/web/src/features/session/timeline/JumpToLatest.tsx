import { Icon } from '../../../ui/Icon';

/** Props of {@link JumpToLatest}. */
export interface JumpToLatestProps {
  /** Scrolls the chat to its end. */
  onJump: () => void;
}

/**
 * "Jump to latest" (SPEC.md "Jump to latest"): a 36px frosted circle with an
 * arrow, centred above the composer, shown while new content arrived below
 * what the user is reading. 40px on phones.
 *
 * @param props - What a press does.
 * @returns The button.
 */
export function JumpToLatest({ onJump }: JumpToLatestProps) {
  return (
    <div className="pointer-events-none absolute inset-x-0 bottom-full z-10 flex justify-center pb-3">
      <button
        type="button"
        aria-label="Jump to latest"
        onClick={onJump}
        className="frost hov pointer-events-auto inline-flex size-9 items-center justify-center rounded-full border border-line-raised bg-popover p-0 text-ink shadow-popover mobile:size-10"
      >
        <Icon name="arrow-down" />
      </button>
    </div>
  );
}
