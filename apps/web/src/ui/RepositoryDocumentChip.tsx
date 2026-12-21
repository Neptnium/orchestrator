import { useRef, useState, type MouseEvent, type ReactNode } from 'react';
import { useIsMobile } from '../shell/use-is-mobile';
import { cx } from './cx';
import { HoverCard } from './HoverCard';
import { Icon } from './Icon';
import { Popover } from './Popover';

const CHIP =
  'hov inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-chip border-0 bg-surface-2 px-1.5 py-px align-baseline text-secondary text-ink no-underline';
const ACTION = 'self-start text-code-ink underline underline-offset-2';

/**
 * A repository document chip and its preview, with optional center-pane navigation.
 * @param props - Host URL, chip and preview content, and optional in-app opener.
 * @returns A chat chip that preserves native link gestures to the host page.
 */
export function RepositoryDocumentChip({
  href,
  label,
  previewLabel,
  externalLabel,
  hostLabel,
  summary,
  children,
  onOpen,
}: {
  href: string;
  label: string;
  previewLabel: string;
  externalLabel: string;
  hostLabel: string;
  summary: ReactNode;
  children: ReactNode;
  onOpen?: () => void;
}) {
  const mobile = useIsMobile();
  const anchor = useRef<HTMLButtonElement>(null);
  const [previewOpen, setPreviewOpen] = useState(false);
  const external = { href, target: '_blank', rel: 'noopener noreferrer' };
  const follow = (event: MouseEvent<HTMLAnchorElement>) => {
    if (
      onOpen === undefined ||
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    )
      return;
    event.preventDefault();
    setPreviewOpen(false);
    onOpen();
  };
  const card = (
    <div className="flex min-w-0 flex-col gap-2 text-secondary text-ink-2">
      {summary}
      {onOpen === undefined ? (
        <a {...external} className={ACTION}>
          {externalLabel} <Icon name="external" size={12} className="inline" />
        </a>
      ) : (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2 border-t border-line pt-2">
          <a
            {...external}
            onClick={follow}
            className="hov rounded-control border border-line-raised px-2.5 py-1 font-medium text-ink no-underline"
          >
            Open
          </a>
          <a {...external} className="text-ink-3 underline underline-offset-2 hover:text-ink">
            Open on {hostLabel} <Icon name="external" size={12} className="inline" />
          </a>
        </div>
      )}
    </div>
  );
  if (!mobile) {
    return (
      <HoverCard content={card} interactive={onOpen !== undefined}>
        {(trigger) => (
          <a {...trigger} {...external} onClick={follow} aria-label={label} className={CHIP}>
            {children}
          </a>
        )}
      </HoverCard>
    );
  }

  const previewButton = (
    <button
      type="button"
      ref={anchor}
      aria-label={onOpen === undefined ? label : `Preview ${previewLabel.toLowerCase()}`}
      aria-expanded={previewOpen}
      aria-haspopup="dialog"
      className={cx(CHIP, onOpen !== undefined && 'rounded-l-none')}
      onClick={() => {
        setPreviewOpen(!previewOpen);
      }}
    >
      {onOpen === undefined ? children : <Icon name="chevron-down" size={13} />}
    </button>
  );
  return (
    <>
      {onOpen === undefined ? (
        previewButton
      ) : (
        <span className="inline-flex max-w-full align-baseline">
          <a
            {...external}
            onClick={follow}
            aria-label={label}
            className={cx(CHIP, 'rounded-r-none')}
          >
            {children}
          </a>
          {previewButton}
        </span>
      )}
      <Popover
        open={previewOpen}
        anchorRef={anchor}
        label={previewLabel}
        className="w-[300px] px-4 py-3.5"
        onClose={() => {
          setPreviewOpen(false);
        }}
      >
        {card}
      </Popover>
    </>
  );
}
