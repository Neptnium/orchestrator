import {
  DEFAULT_SCRIPT_STEP_MINUTES,
  MAX_SCRIPT_COMMAND_LENGTH,
  MAX_SCRIPT_PHASE_MINUTES,
  MAX_SCRIPT_STEPS,
  SCRIPT_PATH_VARIABLES,
  SCRIPT_PHASE_LABELS,
  SCRIPT_PHASES,
  type Project,
  type ScriptPhase,
  type ScriptStep,
} from '@app/protocol';
import { useEffect, useId, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { errorMessage } from '../../../lib/http';
import { Button } from '../../../ui/Button';
import { cx } from '../../../ui/cx';
import { Icon } from '../../../ui/Icon';
import { IconButton } from '../../../ui/IconButton';
import { SegmentedControl } from '../../../ui/SegmentedControl';
import { Toggle } from '../../../ui/Toggle';
import { FieldMessage, TabScroll, useInsideTabScroll } from '../layout';
import { useProjectPatch } from '../project-patch';
import {
  checkDraft,
  draftMatches,
  dropPosition,
  moveStep,
  newStep,
  toDraft,
  type DraftCheck,
  type DraftStep,
  type StepErrors,
} from '../script-draft';
import { SettingsIcon } from '../SettingsIcon';
import { useUnsavedChanges } from '../unsaved-changes';
import { formatCount } from '../validation';

/*
 * The Scripts tab (docs/protocol.md "Scripts"): the Setup and Cleanup steps
 * of the project, edited as drafts and saved together with "Save changes"
 * in the sticky footer (a phase replaces its whole list). Steps move by
 * dragging their handle or with the arrow keys on it. Limits show before
 * the server would refuse them.
 */

/** What each phase does, under the segmented control. */
const PHASE_TEXT: Readonly<Record<ScriptPhase, readonly string[]>> = {
  setup: [
    "Runs before the agent starts, in a new session's worktree.",
    `Steps run in order. A failed step stops launch. Each step runs for up to its time limit (${String(DEFAULT_SCRIPT_STEP_MINUTES.setup)} minutes unless you change it), ${String(MAX_SCRIPT_PHASE_MINUTES.setup)} minutes for all steps together.`,
    "Shell: /bin/sh in the session's sandbox, with the project's environment variables.",
  ],
  cleanup: [
    'Runs when a session stops, after its agent closed.',
    `Every step runs, even after one fails. Each step runs for up to its time limit (${String(DEFAULT_SCRIPT_STEP_MINUTES.cleanup)} minutes unless you change it), ${String(MAX_SCRIPT_PHASE_MINUTES.cleanup)} minutes for all steps together.`,
    "Shell: /bin/sh in the session's sandbox, with the project's environment variables.",
  ],
};

/** A command's length from which its counter shows (90% of the limit). */
const COUNTER_FROM = Math.floor(MAX_SCRIPT_COMMAND_LENGTH * 0.9);

/** Drafts of both phases; null: the saved steps, untouched. */
type Drafts = Record<ScriptPhase, DraftStep[] | null>;

/** Props of {@link StepCard}. */
interface StepCardProps {
  /** The step. */
  step: DraftStep;
  /** Its position, from 0. */
  index: number;
  /** Number of steps. */
  count: number;
  /** Issues of its fields. */
  errors: StepErrors;
  /** Whether it is being dragged. */
  dragging: boolean;
  /** Id of the reorder instructions. */
  instructionsId: string;
  /** Changes some fields. */
  onChange: (changes: Partial<DraftStep>) => void;
  /** Moves it to a position (keyboard). */
  onMove: (to: number) => void;
  /** Starts a pointer drag from the handle. */
  onDragStart: (event: PointerEvent<HTMLButtonElement>) => void;
  /** Removes it. */
  onDelete: () => void;
  /** Registers the handle, for focus after a move or a deletion. */
  handleRef: (node: HTMLButtonElement | null) => void;
  /** Registers the command field, for focus after "Add step". */
  commandRef: (node: HTMLTextAreaElement | null) => void;
}

/**
 * A step: handle, name, enabled switch, time limit, delete, and the command
 * in the code font.
 *
 * @param props - Step, position, issues and handlers.
 * @returns The list item.
 */
function StepCard({
  step,
  index,
  count,
  errors,
  dragging,
  instructionsId,
  onChange,
  onMove,
  onDragStart,
  onDelete,
  handleRef,
  commandRef,
}: StepCardProps) {
  const position = `Step ${String(index + 1)}`;
  const ids = { name: useId(), minutes: useId(), command: useId() };
  const onHandleKey = (event: KeyboardEvent<HTMLButtonElement>): void => {
    const targets: Record<string, number> = {
      ArrowUp: index - 1,
      ArrowDown: index + 1,
      Home: 0,
      End: count - 1,
    };
    const to = targets[event.key];
    if (to === undefined) return;
    event.preventDefault();
    if (to >= 0 && to < count && to !== index) onMove(to);
  };
  return (
    <li
      data-step={step.key}
      className={cx(
        'flex flex-col gap-2.5 rounded-card transition-shadow motion-reduce:transition-none',
        dragging && 'bg-surface-2 shadow-popover outline outline-line-strong',
      )}
    >
      <div className="flex flex-wrap items-center gap-2">
        <button
          ref={handleRef}
          type="button"
          aria-label={`Move ${position}`}
          aria-describedby={instructionsId}
          onKeyDown={onHandleKey}
          onPointerDown={onDragStart}
          className="hov -ml-2 inline-flex size-7 flex-none cursor-grab touch-none items-center justify-center rounded-control border-0 bg-transparent text-ink-3 active:cursor-grabbing mobile:size-10"
        >
          <SettingsIcon name="grip" size={14} />
        </button>
        <input
          id={ids.name}
          type="text"
          aria-label={`${position} name`}
          aria-invalid={errors.name === undefined ? undefined : true}
          aria-describedby={errors.name === undefined ? undefined : `${ids.name}-error`}
          value={step.name}
          placeholder={position}
          autoComplete="off"
          spellCheck={false}
          onChange={(event) => {
            onChange({ name: event.target.value });
          }}
          className="h-8 min-w-[120px] flex-1 rounded-control border border-transparent bg-transparent px-2 text-ui font-medium text-ink placeholder:text-ink hover:border-line focus:border-line-strong mobile:h-10"
        />
        <span className="ml-auto flex items-center gap-2">
          <Toggle
            size="sm"
            checked={step.enabled}
            label={`${position} enabled`}
            onCheckedChange={(enabled) => {
              onChange({ enabled });
            }}
            className="relative before:absolute before:-inset-2.5 before:content-['']"
          />
          <input
            id={ids.minutes}
            type="text"
            inputMode="numeric"
            aria-label={`${position} time limit in minutes`}
            aria-invalid={errors.minutes === undefined ? undefined : true}
            aria-describedby={errors.minutes === undefined ? undefined : `${ids.minutes}-error`}
            value={step.minutes}
            onChange={(event) => {
              onChange({ minutes: event.target.value });
            }}
            className={cx(
              'num h-8 w-12 rounded-control border bg-surface px-2.5 text-right text-ui text-ink mobile:h-10',
              errors.minutes === undefined ? 'border-line-strong' : 'border-red',
            )}
          />
          <span className="text-secondary text-ink-3">min</span>
          <IconButton
            icon="trash"
            label={`Delete ${position}`}
            onClick={onDelete}
            className="size-[30px]! mobile:size-10!"
          />
        </span>
      </div>
      <textarea
        ref={commandRef}
        id={ids.command}
        aria-label={`${position} command`}
        aria-invalid={errors.command === undefined ? undefined : true}
        aria-describedby={
          errors.command === undefined ? `${ids.command}-count` : `${ids.command}-error`
        }
        rows={2}
        value={step.command}
        spellCheck={false}
        autoComplete="off"
        onChange={(event) => {
          onChange({ command: event.target.value });
        }}
        className={cx(
          'mono block w-full resize-y rounded-control border bg-surface px-3.5 py-3 text-code text-ink outline-0',
          errors.command === undefined ? 'border-line-strong' : 'border-red',
          !step.enabled && 'opacity-60',
        )}
      />
      <div className="flex flex-wrap items-start gap-x-3 gap-y-1 empty:hidden">
        {errors.name !== undefined && (
          <FieldMessage id={`${ids.name}-error`}>{errors.name}</FieldMessage>
        )}
        {errors.minutes !== undefined && (
          <FieldMessage id={`${ids.minutes}-error`}>{errors.minutes}</FieldMessage>
        )}
        {errors.command !== undefined && (
          <FieldMessage id={`${ids.command}-error`}>{errors.command}</FieldMessage>
        )}
        {step.command.length >= COUNTER_FROM && (
          <FieldMessage
            id={`${ids.command}-count`}
            tone={step.command.length > MAX_SCRIPT_COMMAND_LENGTH ? 'error' : 'note'}
            className="num ml-auto"
          >
            {formatCount(step.command.length)} / {formatCount(MAX_SCRIPT_COMMAND_LENGTH)} characters
          </FieldMessage>
        )}
      </div>
    </li>
  );
}

/** Props of {@link PhaseEditor}. */
interface PhaseEditorProps {
  /** The phase. */
  phase: ScriptPhase;
  /** Its drafts. */
  steps: readonly DraftStep[];
  /** What {@link checkDraft} found. */
  check: DraftCheck;
  /** Replaces the drafts. */
  onChange: (steps: DraftStep[]) => void;
}

/**
 * The steps of a phase, "Add step", and the time they add up to.
 *
 * @param props - Phase, drafts, check and change handler.
 * @returns The editor.
 */
function PhaseEditor({ phase, steps, check, onChange }: PhaseEditorProps) {
  const listRef = useRef<HTMLOListElement>(null);
  const addRef = useRef<HTMLButtonElement>(null);
  const handles = useRef(new Map<string, HTMLButtonElement>());
  const commands = useRef(new Map<string, HTMLTextAreaElement>());
  const focusNext = useRef<{ key: string; target: 'handle' | 'command' } | 'add' | null>(null);
  const [dragging, setDragging] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState('');
  const instructionsId = useId();
  const maxMinutes = MAX_SCRIPT_PHASE_MINUTES[phase];
  const full = steps.length >= MAX_SCRIPT_STEPS;

  useEffect(() => {
    const next = focusNext.current;
    if (next === null) return;
    focusNext.current = null;
    if (next === 'add') addRef.current?.focus();
    else if (next.target === 'handle') handles.current.get(next.key)?.focus();
    else commands.current.get(next.key)?.focus();
  });

  const move = (from: number, to: number, announce: boolean): void => {
    const step = steps[from];
    if (step === undefined) return;
    onChange(moveStep(steps, from, to));
    if (announce) {
      focusNext.current = { key: step.key, target: 'handle' };
      setAnnouncement(`Step moved to position ${String(to + 1)} of ${String(steps.length)}.`);
    }
  };

  const startDrag = (index: number, event: PointerEvent<HTMLButtonElement>): void => {
    if (event.button !== 0 || listRef.current === null) return;
    const step = steps[index];
    if (step === undefined) return;
    event.preventDefault();
    const handle = event.currentTarget;
    handle.setPointerCapture(event.pointerId);
    setDragging(step.key);
    let current: DraftStep[] = [...steps];
    let from = index;
    const onMoveEvent = (moveEvent: globalThis.PointerEvent): void => {
      const items = Array.from(listRef.current?.querySelectorAll<HTMLElement>('[data-step]') ?? []);
      const middles = items.map((item) => {
        const box = item.getBoundingClientRect();
        return box.top + box.height / 2;
      });
      const to = dropPosition(moveEvent.clientY, middles, from);
      if (to === from) return;
      current = moveStep(current, from, to);
      from = to;
      onChange(current);
    };
    const onEnd = (): void => {
      handle.removeEventListener('pointermove', onMoveEvent);
      handle.removeEventListener('pointerup', onEnd);
      handle.removeEventListener('pointercancel', onEnd);
      setDragging(null);
      if (from !== index) {
        setAnnouncement(`Step moved to position ${String(from + 1)} of ${String(steps.length)}.`);
      }
    };
    handle.addEventListener('pointermove', onMoveEvent);
    handle.addEventListener('pointerup', onEnd);
    handle.addEventListener('pointercancel', onEnd);
  };

  return (
    <div className="flex flex-col gap-4">
      <p id={instructionsId} className="v2-sr-only">
        Press the up or down arrow keys to move the step.
      </p>
      {steps.length === 0 ? (
        <p className="m-0 rounded-card border border-dashed border-line-strong px-4 py-5 text-center text-secondary text-ink-3">
          No {SCRIPT_PHASE_LABELS[phase].toLowerCase()} steps yet. A session{' '}
          {phase === 'setup' ? 'starts its agent right away' : 'stops without running anything'}.
        </p>
      ) : (
        <ol
          ref={listRef}
          aria-label={`${SCRIPT_PHASE_LABELS[phase]} steps`}
          className="m-0 flex list-none flex-col gap-4 p-0"
        >
          {steps.map((step, index) => (
            <StepCard
              key={step.key}
              step={step}
              index={index}
              count={steps.length}
              errors={check.stepErrors[index] ?? {}}
              dragging={dragging === step.key}
              instructionsId={instructionsId}
              onChange={(changes) => {
                onChange(
                  steps.map((entry) => (entry.key === step.key ? { ...entry, ...changes } : entry)),
                );
              }}
              onMove={(to) => {
                move(index, to, true);
              }}
              onDragStart={(event) => {
                startDrag(index, event);
              }}
              onDelete={() => {
                const neighbour = steps[index + 1] ?? steps[index - 1];
                focusNext.current =
                  neighbour === undefined ? 'add' : { key: neighbour.key, target: 'handle' };
                onChange(steps.filter((entry) => entry.key !== step.key));
                setAnnouncement(`Step ${String(index + 1)} deleted.`);
              }}
              handleRef={(node) => {
                if (node === null) handles.current.delete(step.key);
                else handles.current.set(step.key, node);
              }}
              commandRef={(node) => {
                if (node === null) commands.current.delete(step.key);
                else commands.current.set(step.key, node);
              }}
            />
          ))}
        </ol>
      )}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <Button
          ref={addRef}
          icon="plus"
          disabled={full}
          onClick={() => {
            const step = newStep(phase);
            focusNext.current = { key: step.key, target: 'command' };
            onChange([...steps, step]);
          }}
          className="-ml-2.5 h-[34px] mobile:h-10"
        >
          Add step
        </Button>
        <span
          className={cx(
            'num ml-auto text-secondary',
            check.totalMinutes > maxMinutes ? 'text-red' : 'text-ink-3',
          )}
        >
          {String(steps.length)} of {String(MAX_SCRIPT_STEPS)} steps · enabled steps{' '}
          {String(check.totalMinutes)} of {String(maxMinutes)} min
        </span>
      </div>
      {full && (
        <FieldMessage tone="note">
          A phase holds at most {String(MAX_SCRIPT_STEPS)} steps: delete one to add another.
        </FieldMessage>
      )}
      {check.listError !== null && <FieldMessage>{check.listError}</FieldMessage>}
      <p role="status" className="v2-sr-only">
        {announcement}
      </p>
    </div>
  );
}

/**
 * Joins phase names for the footer ("Setup and Cleanup").
 *
 * @param phases - The phases.
 * @returns Their names.
 */
function phaseNames(phases: readonly ScriptPhase[]): string {
  return phases.map((phase) => SCRIPT_PHASE_LABELS[phase]).join(' and ');
}

/**
 * The Scripts tab.
 *
 * @param props - The project.
 * @returns The tab's content and its footer.
 */
export function ScriptsTab({ project }: { project: Project }) {
  const [phase, setPhase] = useState<ScriptPhase>('setup');
  const [drafts, setDrafts] = useState<Drafts>({ setup: null, cleanup: null });
  const patch = useProjectPatch(project.id);
  const panelId = useId();
  const saved = project.settings.scripts;
  const draftOf = (of: ScriptPhase): DraftStep[] => drafts[of] ?? toDraft(saved[of], of);
  const checks: Record<ScriptPhase, DraftCheck> = {
    setup: checkDraft('setup', draftOf('setup')),
    cleanup: checkDraft('cleanup', draftOf('cleanup')),
  };
  const dirty = SCRIPT_PHASES.filter((of) => {
    const draft = drafts[of];
    return draft !== null && !draftMatches(draft, saved[of]);
  });
  const invalid = dirty.filter((of) => checks[of].steps === null);
  useUnsavedChanges('scripts', phaseNames(dirty), dirty.length > 0);

  const save = (): void => {
    const scripts: Partial<Record<ScriptPhase, ScriptStep[]>> = {};
    for (const of of dirty) {
      const steps = checks[of].steps;
      if (steps !== null) scripts[of] = steps;
    }
    patch.mutate(
      { settings: { scripts } },
      {
        onSuccess: () => {
          setDrafts((current) => {
            const next = { ...current };
            for (const of of dirty) {
              if (scripts[of] !== undefined && current[of] === drafts[of]) next[of] = null;
            }
            return next;
          });
        },
      },
    );
  };

  const nested = useInsideTabScroll();
  let status: string;
  if (patch.isPending) status = 'Saving…';
  else if (dirty.length > 0) status = `Unsaved changes to ${phaseNames(dirty)}`;
  else status = 'No unsaved changes';

  return (
    <>
      <TabScroll className="flex flex-col gap-4 pt-2 pb-6 *:flex-none">
        <SegmentedControl
          label="Script"
          options={SCRIPT_PHASES.map((value) => ({
            value,
            label: SCRIPT_PHASE_LABELS[value],
            panelId,
          }))}
          value={phase}
          onChange={setPhase}
          className="self-start mobile:[&_button]:h-10"
        />
        <div
          id={panelId}
          role="tabpanel"
          aria-label={SCRIPT_PHASE_LABELS[phase]}
          className="flex flex-col gap-4"
        >
          <div className="flex max-w-[640px] flex-col gap-1.5 text-secondary text-ink-2">
            {PHASE_TEXT[phase].map((line) => (
              <p key={line} className="m-0">
                {line}
              </p>
            ))}
          </div>
          <details className="group">
            <summary className="inline-flex cursor-pointer list-none items-center gap-1.5 text-secondary font-medium text-ink [&::-webkit-details-marker]:hidden">
              <Icon
                name="chevron-right"
                size={14}
                className="transition-transform group-open:rotate-90 motion-reduce:transition-none"
              />
              Path variables
            </summary>
            <dl className="mono m-0 mt-2 grid grid-cols-[200px_minmax(0,1fr)] gap-y-1 text-code text-ink-2 mobile:grid-cols-1">
              {SCRIPT_PATH_VARIABLES.map((variable) => (
                <div key={variable.name} className="contents">
                  <dt className="text-code-ink">${variable.name}</dt>
                  <dd className="m-0 mobile:mb-1">{variable.description}</dd>
                </div>
              ))}
            </dl>
          </details>
          <PhaseEditor
            key={phase}
            phase={phase}
            steps={draftOf(phase)}
            check={checks[phase]}
            onChange={(steps) => {
              setDrafts((current) => ({ ...current, [phase]: steps }));
            }}
          />
        </div>
      </TabScroll>
      <div
        className={cx(
          'flex flex-none flex-wrap items-center gap-3 border-t border-line',
          // Inside the Sandbox tab the bar closes the scripts section; alone
          // it was pinned under the tab's scroll area.
          nested ? 'py-3' : 'bg-surface/60 py-3.5 pr-[22px] pl-7 mobile:px-4',
        )}
      >
        <span className="text-secondary text-ink-3" role="status">
          {status}
        </span>
        {patch.isError && <FieldMessage>Could not save: {errorMessage(patch.error)}</FieldMessage>}
        {invalid.length > 0 && (
          <FieldMessage tone="warning">Fix the steps marked in red to save.</FieldMessage>
        )}
        <span className="ml-auto flex gap-2">
          {dirty.length > 0 && (
            <Button
              disabled={patch.isPending}
              onClick={() => {
                patch.reset();
                setDrafts({ setup: null, cleanup: null });
              }}
              className="h-[34px] mobile:h-10"
            >
              Discard
            </Button>
          )}
          <Button
            variant="primary"
            disabled={dirty.length === 0 || invalid.length > 0 || patch.isPending}
            onClick={save}
            className="h-[34px] px-3.5 mobile:h-10"
          >
            Save changes
          </Button>
        </span>
      </div>
    </>
  );
}
