import {
  AGENT_ACCOUNTS_SETTINGS_PAGE_PATH,
  AGENT_DRIVER_LABELS,
  agentOptionsForModel,
  AUTO_COMPACT_WINDOW_LABELS,
  modelOptions,
  normalizeAgentOptions,
  type AgentDriverId,
  type AgentEffort,
  type AgentOptions,
  type Me,
} from '@app/protocol';
import { QueryClientContext } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import {
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type RefObject,
} from 'react';
import { useNow } from '../../../lib/use-now';
import { usePersistentState } from '../../../shell/use-persistent-state';
import { ModelRefreshButton } from '../../agent-accounts/ModelRefreshButton';
import { authKeys } from '../../auth/queries';
import { AgentBadge } from '../../../ui/AgentBadge';
import { Button } from '../../../ui/Button';
import { cx } from '../../../ui/cx';
import { DropdownTrigger } from '../../../ui/DropdownTrigger';
import { Icon } from '../../../ui/Icon';
import { Popover } from '../../../ui/Popover';
import { SearchField } from '../../../ui/SearchField';
import { Spinner } from '../../../ui/Spinner';
import { Tooltip } from '../../../ui/Tooltip';
import type { Placement } from '../../../ui/use-anchored-position';
import { AgentOptionsRow, hasOptionsRow } from './AgentOptionsRow';
import {
  connectedAgentChoices,
  effortFor,
  effortLabel,
  initialModelId,
  isSelectedModel,
  resolveModel,
  searchModels,
  type AgentChoice,
  type ModelList,
  type ModelMatch,
} from './catalog';
import { EffortMenu } from './EffortMenu';

/** What the picker chooses: agent, model and effort. */
export interface ModelSelection {
  /** Agent driver. */
  driver: AgentDriverId;
  /** Model id; null: the driver's default. */
  model: string | null;
  /** Effort; null: the default. */
  effort: AgentEffort | null;
  /**
   * Agent options (fast mode, Ultracode, auto-compact window) that are on.
   * Every form that starts a session and every running session pass them
   * (`{}`: none on), so the picker is the same before and after the sandbox
   * starts. Absent: the picker does not offer them (a handoff, which keeps
   * the session's options).
   */
  agentOptions?: AgentOptions;
}

/**
 * Whether two selections are the same.
 *
 * @param a - A selection.
 * @param b - Another one.
 * @returns True when agent, model, effort and options match.
 */
function sameSelection(a: ModelSelection, b: ModelSelection): boolean {
  return (
    a.driver === b.driver &&
    a.model === b.model &&
    a.effort === b.effort &&
    JSON.stringify(normalizeAgentOptions(a.agentOptions)) ===
      JSON.stringify(normalizeAgentOptions(b.agentOptions))
  );
}

/**
 * Look of the trigger: `pill` is the composer's model pill, `field` the
 * bordered dropdown of a form (the "New task" dialog).
 */
export type ModelPickerVariant = 'pill' | 'field';

/** Props of {@link ModelPicker}. */
export interface ModelPickerProps {
  /** The agent row (see `agentChoices`). */
  agents: readonly AgentChoice[];
  /** Current choice. */
  value: ModelSelection;
  /** Called with a new choice (never with the current one). */
  onChange: (next: ModelSelection) => void;
  /** Trigger look; `pill` by default. */
  variant?: ModelPickerVariant;
  /**
   * Offer only connected providers and fall back to the first one, for a new
   * session (the chat and the New task form). Defaults to true for `pill`.
   */
  connectedOnly?: boolean;
  /**
   * Called when "Connect an agent" leads to Agent accounts, after the picker
   * closes: a dialog holding the picker closes too.
   */
  onConnect?: () => void;
  /** Where the picker opens; above the trigger by default (the composer). */
  placement?: Placement;
  /** Disables the trigger. */
  disabled?: boolean;
  /** Why it is disabled, shown as the trigger's title. */
  disabledReason?: string;
  /** The model or effort shown is being applied: the pill shows a spinner. */
  pending?: boolean;
  /** Text under an unknown model list (what happens until it is known). */
  unknownHint?: string;
  /** Reloads the catalog after an error; no retry button without it. */
  onRetry?: () => void;
  /** Accessible name of a `field` trigger's label element, for `aria-labelledby`. */
  labelId?: string;
  /** Open on first render (previews). */
  defaultOpen?: boolean;
  /** Effort submenu open on first render (previews). */
  defaultEffortOpen?: boolean;
  /** Agent tile shown as hovered, with its tooltip, on first render (previews). */
  defaultTooltipAgent?: AgentDriverId;
}

/** Selector of the picker's surface (the popover), for the effort submenu's position. */
const PANEL_SELECTOR = '[role="dialog"]';

/**
 * Attribute of the element a picker lines up with when its trigger is inside
 * one: the composer's left cluster (`+`, spinner, pill), so the picker
 * starts at the composer's left edge as in V2Composer.html. Without one the
 * picker anchors to its trigger.
 */
export const PICKER_ANCHOR_ATTRIBUTE = 'data-picker-anchor';

/** Default text under an unknown model list. */
const UNKNOWN_HINT = 'It appears once the agent has started. Until then the default model is used.';

/**
 * The label of a selection's model, for the trigger.
 *
 * @param agents - The agent row.
 * @param value - The selection.
 * @returns The model's label, its id, or "Default model".
 */
function modelLabelOf(agents: readonly AgentChoice[], value: ModelSelection): string {
  const list = agents.find((agent) => agent.id === value.driver)?.models ?? { state: 'unknown' };
  return resolveModel(list, value.model).label;
}

/**
 * Accessible name of the trigger: "Model: Claude Code, Opus 5.5, effort Xhigh",
 * then the agent options that are on.
 *
 * @param agentLabel - Agent name.
 * @param modelLabel - Model label.
 * @param effort - Effort, or null when default.
 * @param options - Agent options that are on.
 * @returns The name.
 */
function triggerName(
  agentLabel: string,
  modelLabel: string,
  effort: AgentEffort | null,
  options: AgentOptions = {},
): string {
  const effortPart = effort === null ? '' : `, effort ${effortLabel(effort)}`;
  const optionParts = [
    options.fastMode === true ? ', fast mode' : '',
    options.ultracode === true ? ', Ultracode' : '',
    options.autoCompactWindow === undefined
      ? ''
      : `, auto-compact ${AUTO_COMPACT_WINDOW_LABELS[options.autoCompactWindow]}`,
  ].join('');
  return `Model: ${agentLabel}, ${modelLabel}${effortPart}${optionParts}`;
}

/** Props of {@link AgentTile}. */
interface AgentTileProps {
  /** The agent. */
  agent: AgentChoice;
  /** Whether it is the chosen agent (its models are the ones listed). */
  shown: boolean;
  /** Chooses it. */
  onShow: () => void;
  /** Tooltip shown on first render (previews). */
  defaultTooltip: boolean;
}

/**
 * A 28px agent tile of the picker's agent row, on a 40px button (surface-3
 * when chosen), with its name (and why it cannot be chosen)
 * in a tooltip. A disabled agent stays focusable so the reason can be read.
 *
 * @param props - Agent, state and handler.
 * @returns The tile.
 */
function AgentTile({ agent, shown, onShow, defaultTooltip }: AgentTileProps) {
  const disabled = agent.disabledReason !== null;
  return (
    <Tooltip
      content={disabled ? `${agent.label}: ${agent.disabledReason}` : agent.label}
      defaultOpen={defaultTooltip}
    >
      {(tip) => (
        <button
          {...tip}
          type="button"
          aria-label={agent.label}
          aria-pressed={shown}
          aria-disabled={disabled ? true : undefined}
          onClick={() => {
            if (!disabled) onShow();
          }}
          className={cx(
            'inline-flex size-10 flex-none items-center justify-center rounded-[10px] border-0 p-0',
            shown ? 'bg-surface-3' : 'bg-transparent',
            disabled ? 'cursor-not-allowed opacity-40' : !shown && 'hov',
          )}
        >
          <AgentBadge agent={agent.id} size={28} decorative />
        </button>
      )}
    </Tooltip>
  );
}

/** Props of {@link ListMessage}. */
interface ListMessageProps {
  /** Main line. */
  title: string;
  /** Second line, ink-3. */
  detail?: string;
  /** Leading spinner (loading). */
  busy?: boolean;
  /** Retry action. */
  onRetry?: () => void;
}

/**
 * What the model list shows instead of rows: loading, error, unknown list,
 * no match.
 *
 * @param props - Text, spinner and retry.
 * @returns The message.
 */
function ListMessage({ title, detail, busy = false, onRetry }: ListMessageProps) {
  return (
    <div role="status" className="flex flex-col gap-1 px-3 py-2.5">
      <span className="flex items-center gap-2 text-ui text-ink-2">
        {busy && <Spinner tone="idle" size={14} />}
        {title}
      </span>
      {detail !== undefined && <span className="text-secondary text-ink-3">{detail}</span>}
      {onRetry !== undefined && (
        <Button onClick={onRetry} className="mt-1 self-start">
          Retry
        </Button>
      )}
    </div>
  );
}

/**
 * The message for a model list that has no rows to show.
 *
 * @param list - The shown agent's list.
 * @param query - Search text.
 * @param unknownHint - Text under an unknown list.
 * @param onRetry - Retry after an error.
 * @returns The message.
 */
function emptyMessage(
  list: ModelList,
  query: string,
  unknownHint: string,
  onRetry: (() => void) | undefined,
) {
  if (query.trim() !== '') {
    return <ListMessage title="No agent or model matches your search." />;
  }
  switch (list.state) {
    case 'loading':
      return <ListMessage busy title="Loading models…" />;
    case 'error':
      return <ListMessage title="The model list could not be loaded." onRetry={onRetry} />;
    case 'unknown':
      return <ListMessage title="The model list is not known yet." detail={unknownHint} />;
    case 'known':
      return <ListMessage title="This agent reported no models." detail={unknownHint} />;
  }
}

/**
 * Settings entry offered when the composer has no agent it can use.
 * @param props - Optional handler to close the picker on navigation.
 * @returns A link to the current user's agent accounts.
 */
export function ConnectAgentLink({ onClick }: { onClick?: () => void } = {}) {
  return (
    <Link
      to={AGENT_ACCOUNTS_SETTINGS_PAGE_PATH}
      onClick={onClick}
      className="hov flex min-h-10 items-center gap-2 rounded-control px-3 text-ui font-medium text-ink"
    >
      <Icon name="plus" size={14} className="shrink-0 text-ink-2" />
      Connect an agent
    </Link>
  );
}

/**
 * The composer's model pill and its picker (SPEC.md "Model picker popover",
 * V2Composer.html): a search field, the agent row (28px tiles with
 * tooltips; agents that cannot be chosen are dimmed and say why; choosing
 * one keeps the picker open on its models, default model and effort), the
 * model rows of the chosen agent (or the matches of every agent while searching),
 * and the effort row opening its submenu beside the picker.
 *
 * @remarks
 * Lists come from the API (see `agentChoices`); a `null` model selects the
 * row of the model the default resolves to. Keyboard: ArrowUp/ArrowDown on
 * the trigger open it; in the search field arrows move through the models
 * and Enter chooses; Tab reaches the agent tiles and the effort row;
 * ArrowRight on the effort row opens the submenu; Escape closes the top layer
 * and focus returns to the trigger. Choosing a model or an effort closes the
 * picker.
 *
 * @param props - Agents, selection, change handler, look and preview flags.
 * @returns The trigger and, when open, the picker.
 */
export function ModelPicker(props: ModelPickerProps) {
  const client = useContext(QueryClientContext);
  const user = client?.getQueryData<Me>(authKeys.me)?.id ?? 'guest';
  return <ModelPickerForUser key={user} {...props} preferenceKey={`moreModels.${user}`} />;
}

function ModelPickerForUser({
  agents: choices,
  value: selection,
  onChange,
  variant = 'pill',
  connectedOnly = variant === 'pill',
  onConnect,
  placement = 'top-start',
  disabled = false,
  disabledReason,
  pending = false,
  unknownHint = UNKNOWN_HINT,
  onRetry,
  labelId,
  defaultOpen = false,
  defaultEffortOpen = false,
  defaultTooltipAgent,
  preferenceKey,
}: ModelPickerProps & { preferenceKey: string }) {
  const [more, setMore] = usePersistentState<Partial<Record<AgentDriverId, boolean>>>(
    preferenceKey,
    {},
    (value): value is Partial<Record<AgentDriverId, boolean>> =>
      value !== null &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      Object.values(value).every((entry) => typeof entry === 'boolean'),
  );
  const [open, setOpen] = useState(defaultOpen);
  const [effortOpen, setEffortOpen] = useState(defaultEffortOpen);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(-1);
  const [keyboardActive, setKeyboardActive] = useState(false);
  // Preview: the hovered tile's tooltip opens once the picker is placed.
  const [tooltipReady, setTooltipReady] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  // Resolved when used, from the DOM: an ancestor's ref is not attached yet
  // when a picker open on first render is placed.
  const anchorRef = useMemo<RefObject<HTMLElement | null>>(
    () => ({
      get current() {
        const trigger = triggerRef.current;
        return trigger?.closest<HTMLElement>(`[${PICKER_ANCHOR_ATTRIBUTE}]`) ?? trigger;
      },
    }),
    [],
  );
  const wasOpen = useRef(open);
  const searchRef = useRef<HTMLInputElement>(null);
  const effortRowRef = useRef<HTMLButtonElement>(null);
  const optionRefs = useRef<(HTMLDivElement | null)[]>([]);
  const baseId = useId();
  const listId = `${baseId}-models`;
  const moreId = `${baseId}-more-models`;

  const agents = connectedOnly ? connectedAgentChoices(choices) : choices;
  const fallback =
    !connectedOnly || agents.some((agent) => agent.id === selection.driver)
      ? undefined
      : agents.find((agent) => agent.disabledReason === null);
  const fallbackDriver = fallback?.id;
  const fallbackModel = fallback === undefined ? null : initialModelId(fallback);
  const offersOptions = selection.agentOptions !== undefined;
  // Another agent starts on its default model and effort, without options.
  const restart = (driver: AgentDriverId, model: string | null): ModelSelection => ({
    driver,
    model,
    effort: null,
    ...(offersOptions ? { agentOptions: {} } : {}),
  });
  const value = fallbackDriver === undefined ? selection : restart(fallbackDriver, fallbackModel);
  const noConnectedAgent = connectedOnly && !agents.some((agent) => agent.id === value.driver);

  useEffect(() => {
    if (fallbackDriver !== undefined && !disabled && !pending) {
      onChange({
        driver: fallbackDriver,
        model: fallbackModel,
        effort: null,
        ...(offersOptions ? { agentOptions: {} } : {}),
      });
    }
  }, [disabled, fallbackDriver, fallbackModel, onChange, pending, offersOptions]);

  const agentLabel = AGENT_DRIVER_LABELS[value.driver];
  const modelLabel = modelLabelOf(agents, value);
  const selectedAgent = agents.find((agent) => agent.id === value.driver);
  const selectedList: ModelList = selectedAgent?.models ?? { state: 'unknown' };
  const selectedModel = resolveModel(selectedList, value.model).model;
  const efforts = selectedModel?.supportedEfforts ?? [];
  const options = value.agentOptions ?? {};
  const ultracodeOffered = offersOptions && modelOptions(value.driver, selectedModel).ultracode;
  const optionsRow = offersOptions && hasOptionsRow(value.driver, selectedModel);
  const effortDisabled = efforts.length === 0 && value.effort === null && !ultracodeOffered;
  const matches = searchModels(agents, value.driver, query);
  const showGroups = query.trim() === '';
  const isExtra = (row: ModelMatch) =>
    row.model.featured === false && row.model.id !== selectedModel?.id;
  const primary = showGroups ? matches.filter((row) => !isExtra(row)) : matches;
  const secondary = showGroups ? matches.filter(isExtra) : [];
  const moreOpen = more[value.driver] === true;
  const rows = moreOpen ? [...primary, ...secondary] : primary;
  const severalAgents = new Set(rows.map((row) => row.agent.id)).size > 1;
  const isSelected = (row: ModelMatch): boolean =>
    row.agent.id === value.driver &&
    row.agent.models.state === 'known' &&
    isSelectedModel(row.agent.models, value.model, row.model);
  const selectedIndex = rows.findIndex(isSelected);
  const activeIndex = active >= 0 && active < rows.length ? active : selectedIndex;

  useEffect(() => {
    // The anchor may be a plain box: when closing left focus nowhere, give it to the trigger.
    const active = document.activeElement;
    if (wasOpen.current && !open && (active === null || active === document.body)) {
      triggerRef.current?.focus();
    }
    wasOpen.current = open;
  }, [open]);

  useEffect(() => {
    if (!open || defaultTooltipAgent === undefined) return;
    const frame = requestAnimationFrame(() => {
      setTooltipReady(true);
    });
    return () => {
      cancelAnimationFrame(frame);
    };
  }, [open, defaultTooltipAgent]);

  useEffect(() => {
    if (!keyboardActive || activeIndex < 0) return;
    const node = optionRefs.current[activeIndex];
    if (node !== null && node !== undefined && typeof node.scrollIntoView === 'function') {
      node.scrollIntoView({ block: 'nearest' });
    }
  }, [activeIndex, keyboardActive]);

  const close = (): void => {
    setOpen(false);
    setEffortOpen(false);
  };
  const openPicker = (): void => {
    setQuery('');
    setActive(-1);
    setOpen(true);
  };
  const commit = (next: ModelSelection): void => {
    close();
    if (!sameSelection(next, value)) onChange(next);
  };
  // Options change without closing the picker, as switches do.
  const changeOptions = (agentOptions: AgentOptions): void => {
    const next = { ...value, agentOptions };
    if (!sameSelection(next, value)) onChange(next);
  };
  const choose = (row: ModelMatch): void => {
    if (row.agent.models.state !== 'known') return;
    // Choosing the row a `null` model resolves to keeps "default".
    const keepsDefault =
      isSelected(row) && value.model === null && row.agent.explicitModelRequired !== true;
    commit({
      driver: row.agent.id,
      model: keepsDefault ? null : row.model.id,
      effort: effortFor(value.effort, row.model),
      ...(offersOptions
        ? {
            agentOptions:
              row.agent.id === value.driver
                ? agentOptionsForModel(row.agent.id, row.model, options)
                : {},
          }
        : {}),
    });
  };

  const onSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (rows.length === 0) return;
    const count = rows.length;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const step = event.key === 'ArrowDown' ? 1 : -1;
      const from = activeIndex < 0 ? (step === 1 ? -1 : 0) : activeIndex;
      setKeyboardActive(true);
      setActive((from + step + count) % count);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      const row = rows[activeIndex];
      if (row !== undefined) choose(row);
    }
  };

  const modelRows = rows.map((row, index) => {
    const selected = isSelected(row);
    const isActive = index === activeIndex && keyboardActive;
    const expiration = row.agent.newModelExpirations?.[row.model.id];
    return (
      <div
        key={`${row.agent.id}:${row.model.id}`}
        ref={(node) => {
          optionRefs.current[index] = node;
        }}
        id={`${listId}-${index}`}
        role="option"
        aria-selected={selected}
        onClick={() => {
          choose(row);
        }}
        onPointerMove={() => {
          if (active !== index || keyboardActive) {
            setActive(index);
            setKeyboardActive(false);
          }
        }}
        className={cx(
          'flex h-10 flex-none cursor-default items-center gap-2.5 rounded-control px-3 text-ui text-ink',
          selected ? 'bg-surface-3' : 'hov',
          isActive && 'outline-2 outline-offset-[-2px] outline-focus',
        )}
      >
        {severalAgents && <AgentBadge agent={row.agent.id} decorative />}
        <span className="clip min-w-0 flex-1" title={row.model.label}>
          {row.model.label}
        </span>
        {expiration !== undefined && <NewModelBadge expiration={expiration} />}
        {selected && <Icon name="check" className="flex-none text-ink-2" />}
      </div>
    );
  });

  const triggerProps = {
    ref: triggerRef,
    'aria-haspopup': 'dialog' as const,
    'aria-expanded': open,
    disabled,
    title: disabled ? disabledReason : undefined,
    onClick: () => {
      if (open) close();
      else openPicker();
    },
    onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => {
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
      event.preventDefault();
      openPicker();
    },
  };

  return (
    <>
      {variant === 'pill' ? (
        <button
          {...triggerProps}
          type="button"
          aria-label={
            noConnectedAgent
              ? 'Model: Connect an agent'
              : `${triggerName(agentLabel, modelLabel, value.effort, options)}${pending ? ', applying' : ''}`
          }
          aria-busy={pending ? true : undefined}
          className="hov inline-flex h-8 max-w-[280px] min-w-0 flex-none items-center gap-2 rounded-control border-0 bg-hover px-2.5 text-ui whitespace-nowrap text-ink aria-expanded:bg-surface-3 disabled:text-ink-3 mobile:ml-1 mobile:h-11 mobile:max-w-[200px] mobile:gap-1.5 mobile:rounded-[10px]"
        >
          {!noConnectedAgent && <AgentBadge agent={value.driver} decorative />}
          <span className="clip min-w-0 font-medium">
            {noConnectedAgent ? 'Connect an agent' : modelLabel}
          </span>
          {!noConnectedAgent && value.effort !== null && (
            <span className="flex-none text-ink-2">{effortLabel(value.effort)}</span>
          )}
          {!noConnectedAgent && options.fastMode === true && (
            <svg
              aria-hidden="true"
              viewBox="0 0 24 24"
              width={12}
              height={12}
              fill="currentColor"
              className="flex-none text-ink-2"
            >
              <path d="M4 14a1 1 0 0 1-.78-1.63l9.9-10.2a.5.5 0 0 1 .86.46l-1.92 6.02A1 1 0 0 0 13 10h7a1 1 0 0 1 .78 1.63l-9.9 10.2a.5.5 0 0 1-.86-.46l1.92-6.02A1 1 0 0 0 11 14z" />
            </svg>
          )}
          {pending && <Spinner tone="idle" size={12} />}
        </button>
      ) : (
        <DropdownTrigger
          {...triggerProps}
          aria-labelledby={labelId === undefined ? undefined : `${labelId} ${baseId}-value`}
          leading={noConnectedAgent ? undefined : <AgentBadge agent={value.driver} decorative />}
          className="h-10 max-w-full min-w-0 self-start"
        >
          <span id={`${baseId}-value`} className="clip min-w-0">
            {noConnectedAgent ? (
              'Connect an agent'
            ) : (
              <>
                {agentLabel} · {modelLabel}
                {value.effort !== null && (
                  <span className="text-ink-3"> · {effortLabel(value.effort)}</span>
                )}
              </>
            )}
          </span>
        </DropdownTrigger>
      )}
      <Popover
        open={open}
        onClose={close}
        anchorRef={anchorRef}
        label="Agent and model"
        placement={placement}
        offset={10}
        initialFocusRef={noConnectedAgent ? undefined : searchRef}
        className="w-[320px] max-w-[calc(100vw-16px)] p-2"
      >
        {noConnectedAgent ? (
          <ConnectAgentLink
            onClick={() => {
              close();
              onConnect?.();
            }}
          />
        ) : (
          <>
            <SearchField
              variant="picker"
              ref={searchRef}
              label="Search agents and models"
              placeholder="Search agents and models"
              role="combobox"
              aria-expanded="true"
              aria-controls={moreOpen && secondary.length > 0 ? `${listId} ${moreId}` : listId}
              aria-autocomplete="list"
              aria-activedescendant={activeIndex >= 0 ? `${listId}-${activeIndex}` : undefined}
              autoComplete="off"
              spellCheck={false}
              value={query}
              onChange={(event) => {
                setQuery(event.target.value);
                setActive(-1);
              }}
              onKeyDown={onSearchKeyDown}
            />
            <div
              role="group"
              aria-label="Agents"
              className="flex min-h-11 flex-none flex-wrap items-center gap-1 px-0.5 pt-1"
            >
              {agents.map((agent) => (
                <AgentTile
                  key={`${agent.id}:${String(tooltipReady)}`}
                  agent={agent}
                  shown={agent.id === value.driver}
                  defaultTooltip={tooltipReady && agent.id === defaultTooltipAgent}
                  onShow={() => {
                    setQuery('');
                    setActive(-1);
                    if (agent.id !== value.driver) {
                      onChange(restart(agent.id, initialModelId(agent)));
                    }
                  }}
                />
              ))}
              {selectedAgent?.refreshTargets?.map((target) => (
                <ModelRefreshButton
                  key={target.accountId}
                  accountId={target.accountId}
                  organizationId={target.organizationId}
                  label={target.label}
                  disabledReason={target.disabledReason}
                  iconOnly
                />
              ))}
            </div>
            <div aria-hidden="true" className="mx-1 my-1 h-px flex-none bg-line" />
            <div className="min-h-10 overflow-y-auto">
              <div role="listbox" id={listId} aria-label="Models">
                {modelRows.slice(0, primary.length)}
              </div>
              {secondary.length > 0 && (
                <>
                  <Button
                    aria-expanded={moreOpen}
                    aria-controls={moreId}
                    touchTarget
                    className="h-10 w-full justify-between px-3 text-left"
                    onClick={() => {
                      setMore({ ...more, [value.driver]: !moreOpen });
                      setActive(-1);
                    }}
                  >
                    <span className="mr-auto">More models</span>
                    <Icon name={moreOpen ? 'chevron-down' : 'chevron-right'} size={14} />
                  </Button>
                  <div role="listbox" id={moreId} aria-label="More models" hidden={!moreOpen}>
                    {modelRows.slice(primary.length)}
                  </div>
                </>
              )}
            </div>
            {rows.length === 0 &&
              secondary.length === 0 &&
              emptyMessage(selectedList, query, unknownHint, onRetry)}
            <div aria-hidden="true" className="mx-1 my-1 h-px flex-none bg-line" />
            <button
              ref={effortRowRef}
              type="button"
              aria-haspopup="menu"
              aria-expanded={effortOpen}
              aria-label={`Effort: ${effortLabel(value.effort)}`}
              disabled={effortDisabled}
              title={
                effortDisabled
                  ? selectedModel === undefined
                    ? 'Effort levels are not known yet.'
                    : 'This model has no effort levels.'
                  : undefined
              }
              onClick={() => {
                setEffortOpen((current) => !current);
              }}
              onKeyDown={(event) => {
                if (event.key !== 'ArrowRight') return;
                event.preventDefault();
                setEffortOpen(true);
              }}
              className={cx(
                'flex h-10 w-full flex-none items-center gap-2 rounded-control border-0 pr-2 pl-3 text-left text-ui disabled:cursor-default',
                effortOpen ? 'bg-surface-3' : 'hov bg-transparent',
              )}
            >
              <span className={value.effort === null ? 'text-ink-3' : 'text-ink'}>Effort</span>
              <span className="ml-auto text-ink-3">
                {effortLabel(value.effort)}
                {ultracodeOffered && options.ultracode === true && ' · Ultracode'}
              </span>
              <Icon name="chevron-right" size={14} className="text-ink-3" />
            </button>
            {optionsRow && (
              <>
                <div aria-hidden="true" className="mx-1 my-1 h-px flex-none bg-line" />
                <AgentOptionsRow
                  driver={value.driver}
                  model={selectedModel}
                  value={options}
                  onChange={changeOptions}
                />
              </>
            )}
          </>
        )}
      </Popover>
      <EffortMenu
        open={open && effortOpen && !noConnectedAgent}
        onClose={() => {
          setEffortOpen(false);
        }}
        rowRef={effortRowRef}
        panelSelector={PANEL_SELECTOR}
        efforts={efforts}
        value={value.effort}
        onSelect={(effort) => {
          commit({ ...value, effort });
        }}
        ultracode={
          ultracodeOffered
            ? {
                checked: options.ultracode === true,
                onChange: (checked) => {
                  const { ultracode: _previous, ...rest } = options;
                  changeOptions(checked ? { ...rest, ultracode: true } : rest);
                },
              }
            : undefined
        }
      />
    </>
  );
}

function NewModelBadge({ expiration }: { expiration: string }) {
  const now = useNow(60_000);
  if (Date.parse(expiration) <= now) return null;
  return (
    <span className="flex-none rounded-chip bg-surface-3 px-1.5 text-label text-ink-2">New</span>
  );
}
