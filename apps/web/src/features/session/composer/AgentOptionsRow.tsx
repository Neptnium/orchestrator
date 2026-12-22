/*
 * Layout, labels and tooltips follow the model picker of agent-orchestrator
 * (frontend/src/renderer/components/chat/AgentSwitchPicker.tsx, its fast-mode
 * toggle and auto-compact choices). Copyright 2026 Untrivial, licensed under
 * the Apache License, Version 2.0 (http://www.apache.org/licenses/LICENSE-2.0).
 * Rewritten with this app's primitives and tokens.
 */
import {
  AGENT_DRIVER_LABELS,
  AGENT_DRIVER_OPTIONS,
  AUTO_COMPACT_AUTO_LABEL,
  AUTO_COMPACT_WINDOW_LABELS,
  modelOptions,
  type AgentDriverId,
  type AgentModel,
  type AgentOptions,
  type AutoCompactWindow,
} from '@app/protocol';
import { cx } from '../../../ui/cx';
import { SegmentedControl } from '../../../ui/SegmentedControl';
import { Tooltip } from '../../../ui/Tooltip';

/** Tooltip of the fast mode toggle: what it does and what it costs. */
export const FAST_MODE_HINT =
  'Fast mode: faster replies from the same model, at a higher usage cost';

/** Value of the "Auto" segment (no window chosen). */
const AUTO = 'auto';

/**
 * Whether the picker shows the options row for a model.
 *
 * @remarks
 * What is offered is `modelOptions` of the protocol, before and after the
 * sandbox starts: what the catalog says of the model, and the agent's own
 * table for what it does not say (a model nothing was read about yet).
 *
 * @param driver - The selected agent.
 * @param model - The selected model, if the catalog lists it.
 * @returns True when a fast mode is offered, or the driver has auto-compact windows.
 */
export function hasOptionsRow(driver: AgentDriverId, model: AgentModel | undefined): boolean {
  return (
    modelOptions(driver, model).fastMode ||
    AGENT_DRIVER_OPTIONS[driver].includes('autoCompactWindow')
  );
}

/**
 * Tooltip of the auto-compact choices.
 *
 * @param driver - The selected agent.
 * @returns What the window means and costs.
 */
function windowHint(driver: AgentDriverId): string {
  return `When ${AGENT_DRIVER_LABELS[driver]} compacts the conversation on its own. A larger window keeps more of the conversation in each request, which uses more tokens.`;
}

/**
 * Lucide's `zap`, 14px; filled when on.
 *
 * @param props - `on`: whether fast mode is on (the icon is filled).
 * @returns The icon.
 */
function ZapIcon(props: { on: boolean }) {
  const { on } = props;
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      width={14}
      height={14}
      fill={on ? 'currentColor' : 'none'}
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      className="flex-none"
    >
      <path d="M4 14a1 1 0 0 1-.78-1.63l9.9-10.2a.5.5 0 0 1 .86.46l-1.92 6.02A1 1 0 0 0 13 10h7a1 1 0 0 1 .78 1.63l-9.9 10.2a.5.5 0 0 1-.86-.46l1.92-6.02A1 1 0 0 0 11 14z" />
    </svg>
  );
}

/** Props of {@link AgentOptionsRow}. */
export interface AgentOptionsRowProps {
  /** The selected agent. */
  driver: AgentDriverId;
  /** The selected model, if the catalog lists it: `modelOptions` says what to show. */
  model: AgentModel | undefined;
  /** Options in effect (only those that are on). */
  value: AgentOptions;
  /** Called with the whole new set of options. */
  onChange: (next: AgentOptions) => void;
}

/**
 * The footer row of the model picker: a fast mode toggle on the left (shown
 * when the model has one) and the auto-compact window on the right (Auto,
 * then the windows the model takes; a disabled "Auto" when the agent has
 * windows but this model does not).
 *
 * @param props - Agent, model, options and change handler.
 * @returns The row, or nothing when the model has neither.
 */
export function AgentOptionsRow({ driver, model, value, onChange }: AgentOptionsRowProps) {
  if (!hasOptionsRow(driver, model)) return null;
  const offered = modelOptions(driver, model);
  const fast = offered.fastMode;
  const windows = offered.autoCompactWindows;
  const driverHasWindows = AGENT_DRIVER_OPTIONS[driver].includes('autoCompactWindow');
  const fastOn = value.fastMode === true;
  const setWindow = (window: AutoCompactWindow | typeof AUTO): void => {
    const { autoCompactWindow: _previous, ...rest } = value;
    onChange(window === AUTO ? rest : { ...rest, autoCompactWindow: window });
  };
  return (
    <div className="flex min-h-10 flex-none items-center gap-1 px-1 py-1">
      {fast && (
        <Tooltip content={FAST_MODE_HINT} placement="top">
          {(tip) => (
            <button
              {...tip}
              type="button"
              aria-label="Fast mode"
              aria-pressed={fastOn}
              onClick={() => {
                const { fastMode: _previous, ...rest } = value;
                onChange(fastOn ? rest : { ...rest, fastMode: true });
              }}
              className={cx(
                'inline-flex size-7 flex-none items-center justify-center rounded-control border-0 p-0 mobile:size-10',
                fastOn ? 'bg-surface-3 text-ink' : 'hov bg-transparent text-ink-3',
              )}
            >
              <ZapIcon on={fastOn} />
            </button>
          )}
        </Tooltip>
      )}
      {driverHasWindows && (
        <div
          className="ml-auto flex-none"
          title={windows.length > 0 ? windowHint(driver) : 'Not available for this model'}
        >
          {windows.length > 0 ? (
            <SegmentedControl
              semantics="radio"
              label="Auto-compact"
              value={value.autoCompactWindow ?? AUTO}
              onChange={setWindow}
              options={[
                { value: AUTO, label: AUTO_COMPACT_AUTO_LABEL },
                ...windows.map((window) => ({
                  value: window,
                  label: AUTO_COMPACT_WINDOW_LABELS[window],
                })),
              ]}
              className="[&>button]:px-2 mobile:[&>button]:h-10"
            />
          ) : (
            <span
              role="radiogroup"
              aria-label="Auto-compact"
              aria-disabled="true"
              className="inline-flex rounded-lg border border-line bg-field p-[3px] opacity-50"
            >
              <span
                role="radio"
                aria-checked="true"
                aria-disabled="true"
                className="inline-flex h-control-sm items-center rounded-[calc(var(--radius-lg)-3px)] bg-surface-3 px-2 text-control font-medium text-ink"
              >
                {AUTO_COMPACT_AUTO_LABEL}
              </span>
            </span>
          )}
        </div>
      )}
    </div>
  );
}
