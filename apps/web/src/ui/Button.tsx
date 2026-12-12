import type { ComponentPropsWithRef } from 'react';
import { cx } from './cx';
import { Icon, type IconName } from './Icon';
import { StatusDot } from './StatusDot';
import type { StatusTone } from './tone';

/**
 * Look of a {@link Button}: `primary` is the light button of SPEC.md ("+ Task"),
 * `ghost` the text ghost button of the top bar ("Orchestrator").
 */
export type ButtonVariant = 'primary' | 'ghost';

/** Classes of each variant, including the derived disabled looks. */
const VARIANT_CLASSES: Record<ButtonVariant, string> = {
  primary:
    'gap-1.5 px-3 border border-black/25 bg-ink text-on-light font-semibold shadow-primary enabled:hover:bg-white disabled:border-transparent disabled:bg-control-off disabled:text-ink-3 disabled:shadow-none',
  ghost: 'hov gap-2 px-2.5 border-0 bg-transparent text-ink-2 disabled:text-ink-4',
};

/** Props of {@link Button}. */
export interface ButtonProps extends ComponentPropsWithRef<'button'> {
  /** Look; `ghost` by default. */
  variant?: ButtonVariant;
  /** Give a form action a minimum 40px target on phones. */
  touchTarget?: boolean;
  /** Leading 16px icon. */
  icon?: IconName;
  /**
   * Small activity dot at the icon's top right (the orchestrator's violet dot).
   * Its 2px ring uses `--v2-dot-ring` (panel colour by default) to cut it out
   * of the background.
   */
  iconDot?: StatusTone;
}

/**
 * Button of SPEC.md: 34px tall, radius 8, 14px text, optional leading icon.
 *
 * @param props - Native button props, variant, icon and icon dot. `type`
 *   defaults to `button`.
 * @returns The button.
 */
export function Button({
  variant = 'ghost',
  touchTarget = false,
  icon,
  iconDot,
  type = 'button',
  className,
  children,
  ...rest
}: ButtonProps) {
  return (
    <button
      type={type}
      className={cx(
        'inline-flex h-[34px] flex-none items-center rounded-control text-ui whitespace-nowrap',
        VARIANT_CLASSES[variant],
        touchTarget && 'mobile:min-h-10 mobile:min-w-10',
        className,
      )}
      {...rest}
    >
      {icon !== undefined && (
        <span className="relative inline-flex">
          <Icon name={icon} />
          {iconDot !== undefined && (
            <StatusDot
              tone={iconDot}
              size={6}
              className="absolute -top-0.5 -right-[3px] shadow-[0_0_0_2px_var(--v2-dot-ring,var(--color-panel))]"
            />
          )}
        </span>
      )}
      {children}
    </button>
  );
}
