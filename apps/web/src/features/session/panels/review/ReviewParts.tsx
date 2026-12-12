import { reviewRunLabel, type ReviewRun } from '@app/protocol';
import { useId, useState, type ComponentPropsWithRef, type ReactNode } from 'react';
import { cx } from '../../../../ui/cx';
import { Icon, type IconName } from '../../../../ui/Icon';
import { SectionHeader } from '../../../../ui/SectionHeader';
import { Spinner } from '../../../../ui/Spinner';
import { StatusDot } from '../../../../ui/StatusDot';
import { TONE_TEXT_CLASS } from '../../../../ui/tone';
import { Tooltip } from '../../../../ui/Tooltip';
import { REVIEW_TONE_HUES } from './review-state';

/*
 * Small pieces shared by the Review panel's sections: the collapsible
 * section, a run's status label, the bordered action button of the mockup
 * and an inline alert.
 */

/** Props of {@link ReviewSection}. */
export interface ReviewSectionProps {
  /** Section title (also its landmark name). */
  title: string;
  /** Gap between the header and the body: 4px for rows, 10px for cards (the mockup's). */
  gap?: 'rows' | 'cards';
  /** The body. */
  children: ReactNode;
}

/**
 * A side panel section with a collapsible header (SPEC.md "Side panel
 * sections"): 15px 500 ink-2 title with a chevron, 44px tall on phones.
 *
 * @param props - See {@link ReviewSectionProps}.
 * @returns The section.
 */
export function ReviewSection({ title, gap = 'rows', children }: ReviewSectionProps) {
  const [open, setOpen] = useState(true);
  const bodyId = useId();
  return (
    <section
      aria-label={title}
      className={cx('flex flex-col', gap === 'rows' ? 'gap-1' : 'gap-2.5')}
    >
      <SectionHeader
        title={title}
        level={2}
        expanded={open}
        controlsId={bodyId}
        onToggle={() => {
          setOpen(!open);
        }}
        className="[&_button]:min-h-7 mobile:[&_button]:min-h-11"
      />
      <div
        id={bodyId}
        hidden={!open}
        className={cx('flex-col', gap === 'cards' && 'gap-2.5', open && 'flex')}
      >
        {children}
      </div>
    </section>
  );
}

/** Props of {@link RunStatus}. */
export interface RunStatusProps {
  /** The run. */
  run: Pick<ReviewRun, 'status' | 'verdict'>;
  /** Extra classes. */
  className?: string;
}

/**
 * State of a review run as its card shows it (`reviewRunLabel`): a spinner
 * while it is not final, else a 6px dot, then the label, 13px 500 in the
 * state's hue.
 *
 * @param props - The run.
 * @returns The label.
 */
export function RunStatus({ run, className }: RunStatusProps) {
  const { label, tone, inProgress } = reviewRunLabel(run);
  const hue = REVIEW_TONE_HUES[tone];
  return (
    <span
      className={cx(
        'inline-flex items-center gap-1.5 text-secondary font-medium whitespace-nowrap',
        TONE_TEXT_CLASS[hue],
        className,
      )}
    >
      {inProgress ? <Spinner tone={hue} size={12} /> : <StatusDot tone={hue} size={6} />}
      {label}
    </span>
  );
}

/** Props of {@link FieldButton}. */
export interface FieldButtonProps extends Omit<ComponentPropsWithRef<'button'>, 'disabled'> {
  /** Leading 14px icon. */
  icon?: IconName;
  /** Shows a spinner instead of the icon (the request is on its way). */
  busy?: boolean;
  /**
   * Why the action cannot be done: the button stays focusable (so the
   * tooltip can say why) but is `aria-disabled` and does nothing.
   */
  disabledReason?: string | null;
}

/**
 * The bordered surface button of the Review controls ("Re-run review"):
 * 32px (40px on phones), radius 8, 14px ink, like SPEC's dropdown trigger.
 * When refused, it explains why in a tooltip.
 *
 * @param props - Native button props, icon, busy state and refusal.
 * @returns The button.
 */
export function FieldButton({
  icon,
  busy = false,
  disabledReason = null,
  type = 'button',
  className,
  onClick,
  children,
  ...rest
}: FieldButtonProps) {
  const inert = busy || disabledReason !== null;
  const button = (extra: Partial<ComponentPropsWithRef<'button'>> = {}) => (
    <button
      type={type}
      aria-disabled={inert ? true : undefined}
      onClick={(event) => {
        if (!inert) onClick?.(event);
      }}
      className={cx(
        'hov inline-flex h-8 flex-none items-center gap-1.5 rounded-control border border-line-raised bg-surface px-2.5 text-ui whitespace-nowrap text-ink mobile:h-10',
        'aria-disabled:cursor-default aria-disabled:text-ink-3',
        className,
      )}
      {...rest}
      {...extra}
    >
      {busy ? (
        <Spinner tone="idle" size={14} />
      ) : (
        icon !== undefined && <Icon name={icon} size={14} />
      )}
      {children}
    </button>
  );
  if (disabledReason === null) return button();
  return <Tooltip content={disabledReason}>{(tooltip) => button(tooltip)}</Tooltip>;
}

/** Props of {@link InlineAlert}. */
export interface InlineAlertProps {
  /** The message, or null for none. */
  message: string | null;
  /** Extra classes. */
  className?: string;
}

/**
 * A failed action's message under its control: 13px red, announced at once.
 *
 * @param props - Message.
 * @returns The alert, or nothing without a message.
 */
export function InlineAlert({ message, className }: InlineAlertProps) {
  if (message === null) return null;
  return (
    <p role="alert" className={cx('m-0 text-secondary text-red', className)}>
      {message}
    </p>
  );
}
