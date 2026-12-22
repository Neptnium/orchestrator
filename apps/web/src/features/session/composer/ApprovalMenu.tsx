import {
  APPROVAL_MODE_INFO,
  APPROVAL_MODES,
  type AgentDriverId,
  type ApprovalMode,
  approvalModeDescription,
  NEW_SESSION_APPROVAL_MODE,
} from '@app/protocol';
import { cx } from '../../../ui/cx';
import { DropdownTrigger } from '../../../ui/DropdownTrigger';
import { Icon } from '../../../ui/Icon';
import { Menu, type MenuItem } from '../../../ui/Menu';
import { Spinner } from '../../../ui/Spinner';
import type { Placement } from '../../../ui/use-anchored-position';

/**
 * The three modes with their one-line descriptions (the protocol's wording),
 * the default of a new session marked, and in Auto who decides for the agent.
 *
 * @param driver - The agent, when known.
 * @param ruleDecides - Whether the session said the fixed rule decides in Auto.
 * @returns The menu items.
 */
export function approvalItems(
  driver?: AgentDriverId,
  ruleDecides = false,
): MenuItem<ApprovalMode>[] {
  return APPROVAL_MODES.map((mode) => ({
    value: mode,
    label:
      mode === NEW_SESSION_APPROVAL_MODE
        ? `${APPROVAL_MODE_INFO[mode].label} (default)`
        : APPROVAL_MODE_INFO[mode].label,
    description: approvalModeDescription(mode, driver, ruleDecides),
  }));
}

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
  /** The session said its agent's own judgement is not available: Auto describes the fixed rule. */
  ruleDecides?: boolean;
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
 * open"): "Ask me", "Auto" and "Never ask" (`APPROVAL_MODE_INFO`), each with its
 * one-line description, the current one selected. Keyboard and focus come
 * from the `Menu` primitive.
 *
 * @param props - Mode, change handler, look and state.
 * @returns The trigger and, when open, the menu.
 */
export function ApprovalMenu({
  value,
  driver,
  ruleDecides = false,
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
                label: APPROVAL_MODE_INFO.auto_approve.label,
                description: 'Aider runs headless without approval prompts',
              },
            ]
          : approvalItems(driver, ruleDecides)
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
                  ? `Applying: ${approvalModeDescription(value, driver, ruleDecides)}`
                  : approvalModeDescription(value, driver, ruleDecides)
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
