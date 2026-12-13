import {
  APPROVAL_MODE_INFO,
  APPROVAL_MODES,
  type AgentDriverId,
  type ApprovalMode,
} from '@app/protocol';
import { cx } from '../../../ui/cx';
import { DropdownTrigger } from '../../../ui/DropdownTrigger';
import { Icon } from '../../../ui/Icon';
import { Menu, type MenuItem } from '../../../ui/Menu';
import { Spinner } from '../../../ui/Spinner';
import type { Placement } from '../../../ui/use-anchored-position';

/** The three modes with their one-line descriptions (the protocol's wording). */
const ITEMS: MenuItem<ApprovalMode>[] = APPROVAL_MODES.map((mode) => ({
  value: mode,
  label: APPROVAL_MODE_INFO[mode].label,
  description: APPROVAL_MODE_INFO[mode].description,
}));

/**
 * Look of the trigger: `ghost` is the composer's (shield, mode, chevron;
 * icon-only on phones), `field` the bordered dropdown of a form.
 */
export type ApprovalMenuVariant = 'ghost' | 'field';

/** Props of {@link ApprovalMenu}. */
export interface ApprovalMenuProps {
  /** Current mode. */
  value: ApprovalMode;
  /** Agent, when its supported modes constrain the menu. */
  driver?: AgentDriverId;
  /** Called with a new mode (never with the current one). */
  onChange: (mode: ApprovalMode) => void;
  /** Trigger look; `ghost` by default. */
  variant?: ApprovalMenuVariant;
  /** Where the menu opens; above the trigger, right-aligned, by default (the composer). */
  placement?: Placement;
  /** Disables the trigger. */
  disabled?: boolean;
  /** Why it is disabled, shown as the trigger's title. */
  disabledReason?: string;
  /** The mode shown is being applied: a spinner replaces the shield (ghost trigger). */
  pending?: boolean;
  /** Id of a visible label, for a `field` trigger's `aria-labelledby`. */
  labelId?: string;
  /** Open on first render (previews). */
  defaultOpen?: boolean;
}

/**
 * The approval mode menu (SPEC.md "Composer", V2Composer.html "Approval menu
 * open"): "Approve for me", "Auto" and "Auto-approve", each with its
 * one-line description, the current one selected. Keyboard and focus come
 * from the `Menu` primitive.
 *
 * @param props - Mode, change handler, look and state.
 * @returns The trigger and, when open, the menu.
 */
export function ApprovalMenu({
  value,
  driver,
  onChange,
  variant = 'ghost',
  placement = variant === 'ghost' ? 'top-end' : 'bottom-start',
  disabled = false,
  disabledReason,
  pending = false,
  labelId,
  defaultOpen = false,
}: ApprovalMenuProps) {
  const label = APPROVAL_MODE_INFO[value].label;
  return (
    <Menu
      label="Approval mode"
      items={
        driver === 'aider'
          ? [
              {
                value: 'auto_approve',
                label: 'Auto-approve',
                description: 'Aider runs headless without approval prompts',
              },
            ]
          : ITEMS
      }
      value={value}
      onSelect={(mode) => {
        if (mode !== value) onChange(mode);
      }}
      placement={placement}
      defaultOpen={defaultOpen}
      className="w-[300px]"
      renderTrigger={(props) =>
        variant === 'ghost' ? (
          <DropdownTrigger
            {...props}
            variant="ghost"
            aria-label={`Approval mode: ${label}${pending ? ', applying' : ''}`}
            aria-busy={pending ? true : undefined}
            disabled={disabled}
            title={
              disabled
                ? disabledReason
                : pending
                  ? `Applying: ${APPROVAL_MODE_INFO[value].description}`
                  : APPROVAL_MODE_INFO[value].description
            }
            leading={pending ? <Spinner tone="idle" size={16} /> : <Icon name="shield" />}
            className={cx(
              'disabled:text-ink-4',
              // Phones: a 44px icon button (V2MobileSession.html has no room for the label).
              'mobile:size-11 mobile:justify-center mobile:rounded-[10px] mobile:px-0 mobile:[&>svg:last-child]:hidden',
            )}
          >
            <span className="mobile:hidden">{label}</span>
          </DropdownTrigger>
        ) : (
          <DropdownTrigger
            {...props}
            aria-labelledby={labelId === undefined ? undefined : `${labelId} ${props.id}`}
            disabled={disabled}
            leading={<Icon name="shield" className="text-ink-2" />}
            className="h-10 self-start"
          >
            {label}
          </DropdownTrigger>
        )
      }
    />
  );
}
