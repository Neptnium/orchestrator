import type { ComponentPropsWithRef } from 'react';
import { cx } from './cx';
import { Icon, type IconName } from './Icon';
import { StatusDot } from './StatusDot';
import type { StatusTone } from './tone';

/**
 * Look of a {@link Button}, chosen by what the action means: `primary` the one
 * main action of a region (accent fill), `secondary` a quiet filled surface
 * (Cancel and other secondary actions), `ghost` a text button whose hover is a
 * surface (top bar, toolbars), `destructive` a danger fill for an action that
 * is hard to undo.
 */
export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'destructive';

/** Height of a {@link Button}: `xs` 24px, `sm` 28px, `md` 32px (the default). */
export type ButtonSize = 'xs' | 'sm' | 'md';

/**
 * Classes of each variant. Filled variants share `v2-raised` (theme.css): an
 * inset bevel over an edge 13% darker than the fill; hover and press deepen
 * the fill and never move the button.
 */
const VARIANT_CLASSES: Record<ButtonVariant, string> = {
  primary: 'v2-raised border font-medium [--raised:var(--color-accent)] text-on-light',
  secondary: 'v2-raised border font-medium [--raised:var(--color-surface-2)] text-ink',
  destructive:
    'v2-raised border font-medium [--raised:var(--color-destructive-fill)] text-on-destructive',
  ghost: 'hov border-0 bg-transparent text-ink-2 disabled:text-ink-4',
};

/** Classes of each size. */
const SIZE_CLASSES: Record<ButtonSize, string> = {
  xs: 'h-control-xs gap-1 px-2 text-label',
  sm: 'h-control-sm gap-1.5 px-2.5 text-label',
  md: 'h-control gap-1.5 px-3 text-ui',
};

/** Props of {@link Button}. */
export interface ButtonProps extends ComponentPropsWithRef<'button'> {
  /** Look; `ghost` by default. */
  variant?: ButtonVariant;
  /** Height; `md` (32px) by default. */
  size?: ButtonSize;
  /** Give a form action a minimum 40px target on phones. */
  touchTarget?: boolean;
  /** Leading icon: 16px at `md`, 14px at `sm` and `xs`. */
  icon?: IconName;
  /**
   * Small activity dot at the icon's top right (the orchestrator's violet dot).
   * Its 2px ring uses `--v2-dot-ring` (panel colour by default) to cut it out
   * of the background.
   */
  iconDot?: StatusTone;
}

/**
 * The app's action button (docs/design/v2/DESIGN-LANGUAGE.md, "Buttons"):
 * 32px tall by default, control radius, optional leading icon.
 *
 * @param props - Native button props, variant, size, icon and icon dot. `type`
 *   defaults to `button`.
 * @returns The button.
 */
export function Button({
  variant = 'ghost',
  size = 'md',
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
        'inline-flex flex-none items-center justify-center rounded-control whitespace-nowrap select-none',
        SIZE_CLASSES[size],
        VARIANT_CLASSES[variant],
        touchTarget && 'mobile:min-h-10 mobile:min-w-10',
        className,
      )}
      {...rest}
    >
      {icon !== undefined && (
        <span className="relative inline-flex">
          <Icon name={icon} size={size === 'md' ? 16 : 14} />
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
