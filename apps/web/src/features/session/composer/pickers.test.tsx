// @vitest-environment jsdom
import {
  DriverInfoSchema,
  STARTER_AGENT_MODELS,
  type ApprovalMode,
  type DriverInfo,
} from '@app/protocol';
import { act, useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { typeInto } from '../../../../test/app';
import {
  allByRole,
  cleanup,
  click,
  focused,
  press,
  queryByRole,
  render,
} from '../../../../test/dom';
import {
  composerSessionBySlug,
  drivers,
  neverProbedDrivers,
  olderCatalogDrivers,
} from '../../../../test/fixtures/v2';
import { ApprovalMenu } from './ApprovalMenu';
import {
  agentChoices,
  latestModelReport,
  LOCKED_DRIVER_REASON,
  type AgentChoicesOptions,
} from './catalog';
import { ModelPicker, type ModelSelection } from './ModelPicker';

afterEach(() => {
  cleanup();
});

/** Props of {@link Picker}. */
interface PickerProps {
  /** Starting selection. */
  initial: ModelSelection;
  /** How the agent row is built. */
  choices: AgentChoicesOptions;
  /** Spy on changes. */
  onChange?: (next: ModelSelection) => void;
  /** Retry handler. */
  onRetry?: () => void;
}

/**
 * A model picker wired to state.
 *
 * @param props - Starting selection, agent row options and spies.
 * @returns The picker.
 */
function Picker({ initial, choices, onChange, onRetry }: PickerProps) {
  const [value, setValue] = useState(initial);
  return (
    <ModelPicker
      agents={agentChoices(choices)}
      value={value}
      onChange={(next) => {
        onChange?.(next);
        setValue(next);
      }}
      onRetry={onRetry}
    />
  );
}

/** A loaded catalog (the fixtures' drivers). */
const loaded = { drivers, failed: false };

/**
 * The auto-compact choices the open picker shows.
 * @returns Their labels, in order.
 */
function radioLabels(): string[] {
  return [...document.querySelectorAll('[role="radiogroup"] [role="radio"]')].map(
    (radio) => radio.textContent,
  );
}

/** Claude Code on its default model and effort. */
const CLAUDE_DEFAULT: ModelSelection = { driver: 'claude-code', model: null, effort: null };

/**
 * The model pill.
 *
 * @returns The trigger.
 */
function pill(): HTMLButtonElement {
  const found = document.querySelector<HTMLButtonElement>('button[aria-label^="Model: "]');
  if (found === null) throw new Error('No model pill');
  return found;
}

/**
 * The picker's search field.
 *
 * @returns The input.
 */
function search(): HTMLInputElement {
  const found = document.querySelector<HTMLInputElement>(
    'input[aria-label="Search agents and models"]',
  );
  if (found === null) throw new Error('No search field');
  return found;
}

/**
 * Labels of the model rows, the selected one marked with `*`.
 *
 * @returns The labels.
 */
function rows(): string[] {
  return allByRole('option').map(
    (row) => `${row.textContent.trim()}${row.getAttribute('aria-selected') === 'true' ? '*' : ''}`,
  );
}

/**
 * The element named by the search field's `aria-activedescendant`.
 *
 * @returns Its text, or null.
 */
function activeRow(): string | null {
  const id = search().getAttribute('aria-activedescendant');
  return id === null ? null : (document.getElementById(id)?.textContent.trim() ?? null);
}

/**
 * The element whose accessible name is `name` among `selector`.
 *
 * @param selector - CSS selector.
 * @param name - aria-label or text.
 * @returns The element.
 */
// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- the caller states what it selects, like querySelector<T>.
function byName<T extends HTMLElement>(selector: string, name: string): T {
  const found = Array.from(document.querySelectorAll<T>(selector)).find(
    (candidate) => (candidate.getAttribute('aria-label') ?? candidate.textContent.trim()) === name,
  );
  if (found === undefined) throw new Error(`No ${selector} named ${name}`);
  return found;
}

describe('model picker', () => {
  it('uses the connected account catalog while the session has no model report', () => {
    const accountCatalog = {
      id: 'claude-code' as const,
      available: true,
      reason: null,
      modelsSource: 'reported' as const,
      modelsFetchedAt: '2026-12-14T10:00:00.000Z',
      models: [
        { id: 'account-default', label: 'Account default', isDefault: true, supportedEfforts: [] },
        { id: 'account-only', label: 'Account only', isDefault: false, supportedEfforts: [] },
      ],
    };
    const onChange = vi.fn();
    render(
      <Picker
        initial={CLAUDE_DEFAULT}
        choices={{
          catalog: { drivers: [accountCatalog], failed: false },
          lockedDriver: 'claude-code',
        }}
        onChange={onChange}
      />,
    );
    expect(pill().getAttribute('aria-label')).toBe('Model: Claude Code, Account default');
    click(pill());
    click(byName('[role="option"]', 'Account only'));
    expect(onChange).toHaveBeenLastCalledWith({
      driver: 'claude-code',
      model: 'account-only',
      effort: null,
    });
  });

  it('shows Gemini CLI, OpenCode and Aider and selects a provider-qualified model', () => {
    const extra = (['gemini-cli', 'opencode', 'aider'] as const).map((id) => ({
      id,
      available: true,
      reason: null,
      models: STARTER_AGENT_MODELS[id] ?? [],
      modelsSource: 'static' as const,
    }));
    const onChange = vi.fn();
    render(
      <Picker
        initial={CLAUDE_DEFAULT}
        choices={{ catalog: { drivers: [...drivers, ...extra], failed: false } }}
        onChange={onChange}
      />,
    );
    click(pill());
    for (const agent of ['Gemini CLI', 'OpenCode', 'Aider'])
      expect(byName('button', agent)).toBeDefined();
    click(byName('button', 'OpenCode'));
    click(byName('[role="option"]', 'Claude Sonnet 4.6'));
    expect(onChange).toHaveBeenLastCalledWith({
      driver: 'opencode',
      model: 'anthropic/claude-sonnet-4-6',
      effort: null,
    });
  });

  it('opens with the arrow keys, searches, moves with the arrows and chooses with Enter', () => {
    const onChange = vi.fn();
    render(
      <Picker
        initial={CLAUDE_DEFAULT}
        choices={{ catalog: loaded, lockedDriver: 'claude-code' }}
        onChange={onChange}
      />,
    );
    // A null model shows (and selects) the model the default resolves to.
    expect(pill().getAttribute('aria-label')).toBe('Model: Claude Code, Opus 5.5');
    expect(pill().getAttribute('aria-expanded')).toBe('false');

    press(pill(), 'ArrowUp');
    expect(queryByRole('dialog')?.getAttribute('aria-label')).toBe('Agent and model');
    expect(focused()).toBe(search());
    expect(rows()).toEqual(['Fable 5.2', 'Opus 5.5*', 'Opus 5.5 (1M context)', 'Sonnet 5.5']);

    typeInto(search(), 'opus');
    expect(rows()).toEqual(['Opus 5.5*', 'Opus 5.5 (1M context)']);
    press(search(), 'ArrowDown');
    expect(activeRow()).toBe('Opus 5.5 (1M context)');
    press(search(), 'ArrowDown');
    expect(activeRow()).toBe('Opus 5.5');
    press(search(), 'ArrowUp');
    press(search(), 'Enter');

    expect(onChange).toHaveBeenCalledWith({
      driver: 'claude-code',
      model: 'opus-5.5-1m',
      effort: null,
    });
    expect(queryByRole('dialog')).toBeNull();
    expect(focused()).toBe(pill());
    expect(pill().getAttribute('aria-label')).toBe('Model: Claude Code, Opus 5.5 (1M context)');
  });

  it('says when nothing matches, and choosing the current model changes nothing', () => {
    const onChange = vi.fn();
    render(
      <Picker
        initial={CLAUDE_DEFAULT}
        choices={{ catalog: loaded, lockedDriver: 'claude-code' }}
        onChange={onChange}
      />,
    );
    click(pill());
    typeInto(search(), 'gpt');
    expect(rows()).toEqual([]);
    expect(queryByRole('status')?.textContent).toBe('No agent or model matches your search.');
    const longQuery = 'x'.repeat(260);
    typeInto(search(), longQuery);
    expect(search().value).toBe(longQuery);
    expect(queryByRole('status')?.textContent).toBe('No agent or model matches your search.');
    typeInto(search(), '');
    // The row of the default model keeps the setting at "default".
    click(byName('[role="option"]', 'Opus 5.5'));
    expect(onChange).not.toHaveBeenCalled();
    expect(queryByRole('dialog')).toBeNull();
  });

  it('keeps the effort when the new model accepts it, resets it otherwise', () => {
    const onChange = vi.fn();
    const { events } = composerSessionBySlug('composer-queued');
    render(
      <Picker
        initial={{ driver: 'claude-code', model: 'opus-5.5', effort: 'xhigh' }}
        choices={{
          catalog: loaded,
          lockedDriver: 'claude-code',
          report: latestModelReport(events, 'claude-code'),
        }}
        onChange={onChange}
      />,
    );
    expect(pill().getAttribute('aria-label')).toBe('Model: Claude Code, Opus 5.5, effort Xhigh');
    expect(pill().querySelector('[aria-hidden="true"] img')).not.toBeNull();
    expect(pill().textContent).toBe('Opus 5.5Xhigh');
    click(pill());
    click(byName('[role="option"]', 'Fable 5.2'));
    expect(onChange).toHaveBeenLastCalledWith({
      driver: 'claude-code',
      model: 'fable-5.2',
      effort: 'xhigh',
    });
    // The session reported that Sonnet stops at High.
    click(pill());
    click(byName('[role="option"]', 'Sonnet 5.5'));
    expect(onChange).toHaveBeenLastCalledWith({
      driver: 'claude-code',
      model: 'sonnet-5.5',
      effort: null,
    });
  });

  it('opens the effort submenu beside it; Escape closes one layer at a time', () => {
    const onChange = vi.fn();
    render(
      <Picker
        initial={{ driver: 'claude-code', model: 'opus-5.5', effort: null }}
        choices={{ catalog: loaded, lockedDriver: 'claude-code' }}
        onChange={onChange}
      />,
    );
    click(pill());
    const effortRow = byName<HTMLButtonElement>('button', 'Effort: Default');
    press(effortRow, 'ArrowRight');
    const menu = queryByRole('menu');
    expect(menu?.getAttribute('aria-label')).toBe('Effort');
    expect(allByRole('menuitemradio').map((item) => item.textContent)).toEqual([
      'Default',
      'Low',
      'Medium',
      'High',
      'Xhigh',
    ]);
    expect(focused()?.textContent).toBe('Default');
    press(focused()!, 'Escape');
    expect(queryByRole('menu')).toBeNull();
    expect(queryByRole('dialog')).not.toBeNull();
    expect(focused()).toBe(effortRow);

    click(effortRow);
    press(focused()!, 'End');
    expect(focused()?.textContent).toBe('Xhigh');
    press(focused()!, 'ArrowDown');
    expect(focused()?.textContent).toBe('Default');
    press(focused()!, 'ArrowUp');
    click(focused() as HTMLElement);
    expect(onChange).toHaveBeenCalledWith({
      driver: 'claude-code',
      model: 'opus-5.5',
      effort: 'xhigh',
    });
    expect(queryByRole('menu')).toBeNull();
    expect(queryByRole('dialog')).toBeNull();
    expect(pill().textContent).toContain('Xhigh');
  });

  it('offers fast mode and the auto-compact window of the model, and keeps the picker open', () => {
    const onChange = vi.fn();
    render(
      <Picker
        initial={{ driver: 'claude-code', model: 'opus-5.5', effort: null, agentOptions: {} }}
        choices={{ catalog: loaded, lockedDriver: 'claude-code' }}
        onChange={onChange}
      />,
    );
    click(pill());
    const fast = byName<HTMLButtonElement>('button', 'Fast mode');
    expect(fast.getAttribute('aria-pressed')).toBe('false');
    click(fast);
    expect(onChange).toHaveBeenLastCalledWith({
      driver: 'claude-code',
      model: 'opus-5.5',
      effort: null,
      agentOptions: { fastMode: true },
    });
    expect(queryByRole('dialog')).not.toBeNull();
    expect(pill().getAttribute('aria-label')).toBe('Model: Claude Code, Opus 5.5, fast mode');
    const group = queryByRole('radiogroup');
    expect(group?.getAttribute('aria-label')).toBe('Auto-compact');
    expect(allByRole('radio').map((radio) => radio.textContent)).toEqual([
      'Auto',
      '200k',
      '500k',
      '1M',
    ]);
    click(byName('[role="radio"]', '500k'));
    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ agentOptions: { fastMode: true, autoCompactWindow: '500k' } }),
    );
    click(byName('[role="radio"]', 'Auto'));
    click(byName<HTMLButtonElement>('button', 'Fast mode'));
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ agentOptions: {} }));
  });

  it('puts Ultracode in the effort submenu and drops options a new model lacks', () => {
    const onChange = vi.fn();
    render(
      <Picker
        initial={{
          driver: 'claude-code',
          model: 'opus-5.5',
          effort: 'high',
          agentOptions: { fastMode: true, autoCompactWindow: '1m' },
        }}
        choices={{ catalog: loaded, lockedDriver: 'claude-code' }}
        onChange={onChange}
      />,
    );
    click(pill());
    click(byName<HTMLButtonElement>('button', 'Effort: High'));
    const ultracode = queryByRole('menuitemcheckbox');
    expect(ultracode?.textContent).toBe('Ultracode');
    expect(ultracode?.getAttribute('aria-checked')).toBe('false');
    click(ultracode!);
    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({
        agentOptions: { fastMode: true, autoCompactWindow: '1m', ultracode: true },
      }),
    );
    // The switch keeps the submenu open.
    expect(queryByRole('menuitemcheckbox')?.getAttribute('aria-checked')).toBe('true');
    press(focused()!, 'Escape');
    // Fable 5.2 has Ultracode and the windows, no fast mode.
    click(byName('[role="option"]', 'Fable 5.2'));
    expect(onChange).toHaveBeenLastCalledWith({
      driver: 'claude-code',
      model: 'fable-5.2',
      effort: 'high',
      agentOptions: { ultracode: true, autoCompactWindow: '1m' },
    });
    click(pill());
    expect(() => byName('button', 'Fast mode')).toThrow();
    // Sonnet takes no option: the window shows a disabled Auto.
    click(byName('[role="option"]', 'Sonnet 5.5'));
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ agentOptions: {} }));
    click(pill());
    expect(queryByRole('radiogroup')?.getAttribute('aria-disabled')).toBe('true');
  });

  it('offers a form the same options as a running session, from the same catalog', () => {
    // No session and no sandbox: only the catalog of `GET /api/drivers`.
    const onChange = vi.fn();
    render(
      <Picker
        initial={{ driver: 'claude-code', model: null, effort: null, agentOptions: {} }}
        choices={{ catalog: loaded }}
        onChange={onChange}
      />,
    );
    click(pill());
    // Opus 5.5, the default: fast mode, every window, Ultracode.
    const fast = byName<HTMLButtonElement>('button', 'Fast mode');
    expect(fast.getAttribute('aria-pressed')).toBe('false');
    expect(radioLabels()).toEqual(['Auto', '200k', '500k', '1M']);
    click(fast);
    click(byName('[role="radio"]', '500k'));
    click(byName<HTMLButtonElement>('button', 'Effort: Default'));
    click(queryByRole('menuitemcheckbox')!);
    expect(onChange).toHaveBeenLastCalledWith({
      driver: 'claude-code',
      model: null,
      effort: null,
      agentOptions: { fastMode: true, autoCompactWindow: '500k', ultracode: true },
    });
    press(focused()!, 'Escape');
    // Another model drops what it does not take, as in a running session.
    click(byName('[role="option"]', 'Fable 5.2'));
    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ agentOptions: { autoCompactWindow: '500k', ultracode: true } }),
    );
  });

  it("offers the agent's own table for a model nothing was read about yet", () => {
    // An account that was never probed: no model list at all.
    render(
      <Picker
        initial={{ driver: 'claude-code', model: null, effort: null, agentOptions: {} }}
        choices={{ catalog: { drivers: neverProbedDrivers, failed: false } }}
      />,
    );
    click(pill());
    expect(byName('button', 'Fast mode')).toBeDefined();
    expect(radioLabels()).toEqual(['Auto', '200k', '500k', '1M']);
    // No effort level is known, and the submenu still opens for Ultracode.
    click(byName<HTMLButtonElement>('button', 'Effort: Default'));
    expect(queryByRole('menuitemcheckbox')?.textContent).toBe('Ultracode');
    cleanup();

    // A catalog stored before the probe read the options: its rows name the
    // windows only, and both switches are offered until the next refresh.
    render(
      <Picker
        initial={{ driver: 'claude-code', model: 'sonnet-5.5', effort: null, agentOptions: {} }}
        choices={{ catalog: { drivers: olderCatalogDrivers, failed: false } }}
      />,
    );
    click(pill());
    expect(byName('button', 'Fast mode')).toBeDefined();
    click(byName<HTMLButtonElement>('button', 'Effort: Default'));
    expect(queryByRole('menuitemcheckbox')?.textContent).toBe('Ultracode');
    cleanup();

    // Never more than the agent applies: Codex has fast mode only.
    render(
      <Picker
        initial={{ driver: 'codex', model: 'unlisted-model', effort: null, agentOptions: {} }}
        choices={{ catalog: loaded }}
      />,
    );
    click(pill());
    expect(byName('button', 'Fast mode')).toBeDefined();
    expect(queryByRole('radiogroup')).toBeNull();
  });

  it('offers no window for Haiku and Opus 4.5 listed without their options (an API-key catalog)', () => {
    // As a vendor's API lists them: ids and names, nothing read from the agent.
    const listed = DriverInfoSchema.array().parse(
      drivers.map((driver) =>
        driver.id !== 'claude-code'
          ? driver
          : {
              ...driver,
              modelsSource: 'reported',
              models: [
                { id: 'claude-opus-4-8', label: 'Claude Opus 4.8', isDefault: true },
                { id: 'claude-haiku-4-5-20251001', label: 'Claude Haiku 4.5' },
                { id: 'claude-opus-4-5-20251101', label: 'Claude Opus 4.5' },
              ],
            },
      ),
    );
    const onChange = vi.fn();
    render(
      <Picker
        initial={{
          driver: 'claude-code',
          model: 'claude-opus-4-8',
          effort: null,
          agentOptions: { fastMode: true, autoCompactWindow: '500k' },
        }}
        choices={{ catalog: { drivers: listed, failed: false } }}
        onChange={onChange}
      />,
    );
    click(pill());
    expect(radioLabels()).toEqual(['Auto', '200k', '500k', '1M']);
    // Their window is Claude Code's own: the choice is dropped with the model
    // change, and only a disabled "Auto" shows. Fast mode is still not known.
    click(byName('[role="option"]', 'Claude Haiku 4.5'));
    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ agentOptions: { fastMode: true } }),
    );
    click(pill());
    expect(queryByRole('radiogroup')?.getAttribute('aria-disabled')).toBe('true');
    expect(byName('button', 'Fast mode')).toBeDefined();
    click(byName('[role="option"]', 'Claude Opus 4.5'));
    click(pill());
    expect(queryByRole('radiogroup')?.getAttribute('aria-disabled')).toBe('true');
  });

  it('shows no options where they do not apply: a handoff, or Codex without fast mode', () => {
    render(
      <Picker
        initial={{ driver: 'claude-code', model: 'opus-5.5', effort: null }}
        choices={{ catalog: loaded }}
      />,
    );
    click(pill());
    expect(() => byName('button', 'Fast mode')).toThrow();
    expect(queryByRole('radiogroup')).toBeNull();
    cleanup();
    render(
      <Picker
        initial={{ driver: 'codex', model: 'gpt-6.2-astra', effort: null, agentOptions: {} }}
        choices={{ catalog: loaded, lockedDriver: 'codex' }}
      />,
    );
    click(pill());
    // Codex has no auto-compact window, and this model no fast mode.
    expect(queryByRole('radiogroup')).toBeNull();
    expect(() => byName('button', 'Fast mode')).toThrow();
    click(byName('[role="option"]', 'GPT-6.2-Sol'));
    click(pill());
    expect(byName('button', 'Fast mode')).toBeDefined();
  });

  it("shows the other agents of a running session disabled, with the reason, and keeps the session's", () => {
    const onChange = vi.fn();
    render(
      <Picker
        initial={{ driver: 'codex', model: 'gpt-6.2-sol', effort: 'low' }}
        choices={{ catalog: loaded, lockedDriver: 'codex' }}
        onChange={onChange}
      />,
    );
    click(pill());
    const codex = byName<HTMLButtonElement>('button', 'Codex');
    expect(codex.getAttribute('aria-pressed')).toBe('true');
    const claude = byName<HTMLButtonElement>('button', 'Claude Code');
    expect(claude.getAttribute('aria-disabled')).toBe('true');
    act(() => {
      claude.focus();
    });
    expect(queryByRole('tooltip')?.textContent).toBe(`Claude Code: ${LOCKED_DRIVER_REASON}`);
    click(claude);
    expect(onChange).not.toHaveBeenCalled();
    expect(rows()).toEqual(['GPT-6.2-Astra', 'GPT-6.2-Sol*', 'GPT-6.1 Terra', 'GPT-6.1-Sol']);
  });

  it('in a form, chooses another agent from its tile or from the search', () => {
    const onChange = vi.fn();
    render(<Picker initial={CLAUDE_DEFAULT} choices={{ catalog: loaded }} onChange={onChange} />);
    click(pill());
    click(byName('button', 'Codex'));
    expect(onChange).toHaveBeenLastCalledWith({ driver: 'codex', model: null, effort: null });
    expect(queryByRole('dialog')).not.toBeNull();
    expect(rows()[0]).toBe('GPT-6.2-Astra*');

    typeInto(search(), 'opus');
    expect(rows()).toEqual(['Opus 5.5', 'Opus 5.5 (1M context)']);
    press(search(), 'ArrowDown');
    press(search(), 'Enter');
    expect(onChange).toHaveBeenLastCalledWith({
      driver: 'claude-code',
      model: 'opus-5.5',
      effort: null,
    });
  });

  it('says when the list is loading, failed (with retry) or not known yet', () => {
    const onRetry = vi.fn();
    render(
      <Picker
        initial={CLAUDE_DEFAULT}
        choices={{ catalog: { drivers: undefined, failed: false }, lockedDriver: 'claude-code' }}
        onRetry={onRetry}
      />,
    );
    expect(pill().getAttribute('aria-label')).toBe('Model: Claude Code, Default model');
    click(pill());
    expect(queryByRole('status')?.textContent).toBe('Loading models…');
    const effortRow = byName<HTMLButtonElement>('button', 'Effort: Default');
    expect(effortRow.disabled).toBe(true);
    expect(effortRow.title).toBe('Effort levels are not known yet.');
    cleanup();

    render(
      <Picker
        initial={CLAUDE_DEFAULT}
        choices={{ catalog: { drivers: undefined, failed: true }, lockedDriver: 'claude-code' }}
        onRetry={onRetry}
      />,
    );
    click(pill());
    expect(queryByRole('status')?.textContent).toContain('The model list could not be loaded.');
    click(byName('button', 'Retry'));
    expect(onRetry).toHaveBeenCalledOnce();
    cleanup();

    const unreported: DriverInfo[] = drivers.map((driver) => ({ ...driver, models: [] }));
    render(
      <Picker
        initial={CLAUDE_DEFAULT}
        choices={{ catalog: { drivers: unreported, failed: false }, lockedDriver: 'claude-code' }}
      />,
    );
    click(pill());
    expect(queryByRole('status')?.textContent).toContain('The model list is not known yet.');
    expect(rows()).toEqual([]);
  });

  it('cannot open once disabled, and says why', () => {
    render(
      <ModelPicker
        agents={agentChoices({ catalog: loaded, lockedDriver: 'claude-code' })}
        value={CLAUDE_DEFAULT}
        onChange={vi.fn()}
        disabled
        disabledReason="This session has ended."
      />,
    );
    expect(pill().disabled).toBe(true);
    expect(pill().title).toBe('This session has ended.');
  });
});

/**
 * An approval menu wired to state.
 *
 * @param props - Spy on changes, disabled flag.
 * @returns The menu.
 */
function Approval({ onChange }: { onChange: (mode: ApprovalMode) => void }) {
  const [value, setValue] = useState<ApprovalMode>('auto');
  return (
    <ApprovalMenu
      value={value}
      onChange={(mode) => {
        onChange(mode);
        setValue(mode);
      }}
    />
  );
}

describe('approval menu', () => {
  it('offers only Never ask for headless Aider', () => {
    render(<ApprovalMenu driver="aider" value="auto_approve" onChange={vi.fn()} />);
    press(byName('button', 'Approval mode: Never ask'), 'ArrowDown');
    expect(allByRole('menuitemradio').map((item) => item.textContent)).toEqual([
      'Never askAider runs headless without approval prompts',
    ]);
  });

  it('says in Auto that Claude Code decides which actions are safe', () => {
    render(<ApprovalMenu driver="claude-code" value="auto" onChange={vi.fn()} />);
    const trigger = byName<HTMLButtonElement>('button', 'Approval mode: Auto');
    expect(trigger.title).toBe(
      'Claude Code judges each action: safe ones run, unclear ones ask you, dangerous ones are refused and you are told. With an API key, these checks are billed as usage.',
    );
    press(trigger, 'ArrowDown');
    expect(allByRole('menuitemradio').map((item) => item.textContent)).toEqual([
      'Ask meAsks before anything that changes a file, runs a command or uses the network',
      'Auto (default)Claude Code judges each action: safe ones run, unclear ones ask you, dangerous ones are refused and you are told. With an API key, these checks are billed as usage.',
      'Never askRuns everything without asking',
    ]);
  });

  it('lists the three modes with their descriptions and changes the mode', () => {
    const onChange = vi.fn();
    render(<Approval onChange={onChange} />);
    const trigger = byName<HTMLButtonElement>('button', 'Approval mode: Auto');
    expect(trigger.textContent).toBe('Auto');
    press(trigger, 'ArrowDown');
    expect(queryByRole('menu')?.getAttribute('aria-label')).toBe('Approval mode');
    expect(allByRole('menuitemradio').map((item) => item.textContent)).toEqual([
      'Ask meAsks before anything that changes a file, runs a command or uses the network',
      'Auto (default)Edits run; commands, deletions and network ask you',
      'Never askRuns everything without asking',
    ]);
    expect(focused()?.getAttribute('aria-checked')).toBe('true');
    expect(focused()?.textContent).toContain('Edits run');

    // The current mode changes nothing.
    press(focused()!, 'Enter');
    expect(onChange).not.toHaveBeenCalled();
    click(trigger);
    press(focused()!, 'ArrowDown');
    press(focused()!, 'Enter');
    expect(onChange).toHaveBeenCalledWith('auto_approve');
    expect(focused()).toBe(byName('button', 'Approval mode: Never ask'));
  });

  it('is disabled with its reason once the session ended', () => {
    render(
      <ApprovalMenu value="approve_for_me" onChange={vi.fn()} disabled disabledReason="Ended." />,
    );
    const trigger = byName<HTMLButtonElement>('button', 'Approval mode: Ask me');
    expect(trigger.disabled).toBe(true);
    expect(trigger.title).toBe('Ended.');
  });
});
