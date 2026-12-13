import type { SourceControlConnectionStatus } from '@app/protocol';
import { useEffect, useState, type ReactNode } from 'react';
import { cx } from '../../ui/cx';
import { Icon } from '../../ui/Icon';
import { IconButton } from '../../ui/IconButton';
import { StatusDot } from '../../ui/StatusDot';
import { TONE_TEXT_CLASS } from '../../ui/tone';
import { providerLabel, STATUS_LABELS, STATUS_TONES } from './format';

/*
 * Small pieces of the source control page: the provider's monogram, the
 * status badge, a value to copy into a provider's form, and a notice.
 */

/** How long the copy button shows its result, in milliseconds. */
const COPY_FEEDBACK_MS = 1500;

/**
 * The provider's monogram tile (SPEC.md: no other product's logo), like the
 * agent badges: two letters on surface-2.
 *
 * @param props - The provider name, known or not.
 * @returns The decorative tile.
 */
export function ProviderTile({ provider }: { provider: string }) {
  const label = providerLabel(provider);
  const capitals = label.replace(/[^A-Z]/g, '');
  const monogram = (capitals.length >= 2 ? capitals : label).slice(0, 2).toUpperCase();
  return (
    <span
      aria-hidden="true"
      className="inline-flex size-8 flex-none items-center justify-center rounded-control bg-surface-2 text-[12px] font-semibold tracking-[0.02em] text-ink-2"
    >
      {monogram}
    </span>
  );
}

/**
 * A connection's status: its dot and its word in the status colour, so the
 * colour is never the only signal.
 *
 * @param props - The status.
 * @returns The badge.
 */
export function StatusBadge({ status }: { status: SourceControlConnectionStatus }) {
  const tone = STATUS_TONES[status];
  return (
    <span
      className={cx(
        'inline-flex flex-none items-center gap-1.5 text-secondary font-medium',
        TONE_TEXT_CLASS[tone],
      )}
    >
      <StatusDot tone={tone} />
      {STATUS_LABELS[status]}
    </span>
  );
}

/** Props of {@link CopyValue}. */
export interface CopyValueProps {
  /** What the value is ("Redirect URI"), for the button's name. */
  label: string;
  /** The value, shown in the code font. */
  value: string;
}

/**
 * A value to copy into a provider's form: the text in the code font, and a
 * copy button that shows a check mark (or a failure) for a moment and
 * announces it politely.
 *
 * @param props - Label and value.
 * @returns The value and its button.
 */
export function CopyValue({ label, value }: CopyValueProps) {
  const [result, setResult] = useState<'copied' | 'failed' | null>(null);
  useEffect(() => {
    if (result === null) return;
    const timer = setTimeout(() => {
      setResult(null);
    }, COPY_FEEDBACK_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [result]);
  const copy = (): void => {
    // `navigator.clipboard` is missing on insecure origins: that throws inside the promise.
    Promise.resolve()
      .then(() => navigator.clipboard.writeText(value))
      .then(
        () => {
          setResult('copied');
        },
        () => {
          setResult('failed');
        },
      );
  };
  return (
    <span className="flex min-w-0 items-center gap-1">
      <code className="mono min-w-0 rounded-chip bg-code-bg px-1.5 py-px text-mono break-all text-code-ink">
        {value}
      </code>
      <IconButton
        icon={result === 'copied' ? 'check' : 'copy'}
        label={result === 'failed' ? `Copy ${label} failed` : `Copy ${label}`}
        size={28}
        iconSize={14}
        muted
        onClick={copy}
        className="mobile:size-10!"
      />
      <span role="status" className="v2-sr-only">
        {result === 'copied'
          ? `${label} copied`
          : result === 'failed'
            ? `Could not copy ${label}`
            : ''}
      </span>
    </span>
  );
}

/** Look of a {@link Notice}. */
export type NoticeTone = 'success' | 'warning' | 'error' | 'info';

/** Props of {@link Notice}. */
export interface NoticeProps {
  /** Look and urgency: `error` is an alert, the others are polite. */
  tone: NoticeTone;
  /** The message. */
  children: ReactNode;
  /** Extra content on the right (a dismiss button). */
  end?: ReactNode;
  /** Extra classes. */
  className?: string;
  /** Id, for focus or `aria-describedby`. */
  id?: string;
  /** Takes focus programmatically (the outcome of a provider's callback). */
  focusable?: boolean;
}

/** Icon and colour of each notice tone. */
const NOTICE_LOOK: Readonly<
  Record<NoticeTone, { icon: 'check' | 'info' | 'circle-x'; className: string }>
> = {
  success: { icon: 'check', className: 'text-green' },
  warning: { icon: 'info', className: 'text-orange' },
  error: { icon: 'circle-x', className: 'text-red' },
  info: { icon: 'info', className: 'text-ink-3' },
};

/**
 * A message across the page's column: an icon in the tone's colour, the text
 * in ink-2, on a bordered surface.
 *
 * @param props - Tone, message, trailing content and focus.
 * @returns The notice.
 */
export function Notice({ tone, children, end, className, id, focusable = false }: NoticeProps) {
  const look = NOTICE_LOOK[tone];
  return (
    <div
      id={id}
      role={tone === 'error' ? 'alert' : 'status'}
      tabIndex={focusable ? -1 : undefined}
      className={cx(
        'flex items-start gap-2.5 rounded-card border border-line bg-surface px-4 py-3 outline-none',
        className,
      )}
    >
      <Icon name={look.icon} className={cx('mt-0.5 flex-none', look.className)} />
      <div className="min-w-0 flex-1 text-ink-2">{children}</div>
      {end}
    </div>
  );
}
