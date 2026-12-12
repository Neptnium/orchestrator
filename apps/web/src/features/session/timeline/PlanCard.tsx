import { planProgress, type PlanEntryStatus } from '@app/protocol';
import { useId, useState } from 'react';
import { cx } from '../../../ui/cx';
import { Icon } from '../../../ui/Icon';
import { Spinner } from '../../../ui/Spinner';
import type { PlanItem } from './items';

/**
 * How a step is drawn: its status, or `unfinished` for a step an ended plan
 * left `in_progress` (nothing will update it, see `PlanItem.ended`).
 */
type StepLook = PlanEntryStatus | 'unfinished';

/** Text classes of a step (SPEC.md "Plan card"); a step not finished looks pending. */
const STEP_TEXT: Record<StepLook, string> = {
  pending: 'text-ink-2',
  in_progress: 'text-ink',
  completed: 'text-ink-3 line-through decoration-white/25',
  unfinished: 'text-ink-2',
};

/** What a screen reader hears before a step. */
const STEP_STATUS: Record<StepLook, string> = {
  pending: 'Pending: ',
  in_progress: 'In progress: ',
  completed: 'Done: ',
  unfinished: 'Not finished: ',
};

/**
 * Tells how to draw a step.
 *
 * @param status - The step's status, as the agent last sent it.
 * @param ended - Whether the plan ended.
 * @returns `unfinished` for a step an ended plan left in progress, else its status.
 */
function stepLook(status: PlanEntryStatus, ended: boolean): StepLook {
  return ended && status === 'in_progress' ? 'unfinished' : status;
}

/**
 * The 16px icon of a step: a dashed circle (pending, or not finished), the
 * blue spinner (in progress), a green circle with a check (done).
 *
 * @param props - How the step is drawn.
 * @returns The icon.
 */
function StepIcon({ look }: { look: StepLook }) {
  if (look === 'in_progress') return <Spinner size={16} />;
  if (look === 'pending' || look === 'unfinished') {
    return (
      <svg
        width={16}
        height={16}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={1.75}
        aria-hidden="true"
        className="flex-none text-ink-3"
      >
        <circle cx="12" cy="12" r="8" strokeDasharray="3 3" />
      </svg>
    );
  }
  return (
    <svg
      width={16}
      height={16}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className="flex-none text-green"
    >
      <circle cx="12" cy="12" r="9" className="fill-green/15" />
      <path d="m8.5 12 2.5 2.5 4.5-5" />
    </svg>
  );
}

/** Props of {@link PlanCard}. */
export interface PlanCardProps {
  /** The plan. */
  item: PlanItem;
}

/**
 * The agent's plan (SPEC.md "Plan card"): a bordered card with the plan
 * icon, "Plan", the done count ("2/5") and a chevron; the steps below with
 * their status. Updated in place as the plan changes. It starts open while
 * steps remain and folded to its header once every step is done; the header
 * toggles it. Once the plan ended (its turn or the session did), a step it
 * left in progress is drawn as not finished: the pending look, not the
 * current step. The count stays the protocol's (`planProgress`).
 *
 * @param props - The plan.
 * @returns The card.
 */
export function PlanCard({ item }: PlanCardProps) {
  const { done, total } = planProgress(item.entries);
  const [toggled, setToggled] = useState<boolean | null>(null);
  const expanded = toggled ?? done < total;
  const stepsId = useId();
  return (
    <section
      aria-label="Plan"
      className="flex flex-col gap-1.5 rounded-card border border-line-raised px-[18px] py-3.5 mobile:gap-0 mobile:pt-0.5 mobile:pr-3.5 mobile:pb-2.5 mobile:pl-4"
    >
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={stepsId}
        onClick={() => {
          setToggled(!expanded);
        }}
        className="group flex h-6 w-full items-center gap-2.5 rounded-control border-0 bg-transparent p-0 text-left text-ink mobile:h-11"
      >
        <Icon name="plan" className="text-ink-2" />
        <span className="text-chat font-semibold">Plan</span>
        <span className="num ml-auto text-ui text-ink-3">
          <span className="sr-only">, </span>
          {done}/{total}
          <span className="sr-only"> done</span>
        </span>
        <span className="hov inline-flex size-6 flex-none items-center justify-center rounded-control text-ink-3 group-hover:bg-hover group-hover:text-ink">
          <Icon name={expanded ? 'chevron-up' : 'chevron-down'} size={14} />
        </span>
      </button>
      {item.explanation !== null && item.explanation.trim() !== '' && (
        <p className="m-0 text-secondary break-words text-ink-3">{item.explanation}</p>
      )}
      <ol id={stepsId} hidden={!expanded} className="m-0 flex list-none flex-col p-0">
        {item.entries.map((entry, index) => {
          const look = stepLook(entry.status, item.ended);
          return (
            <li
              key={index}
              aria-current={look === 'in_progress' ? 'step' : undefined}
              className="flex min-h-9 items-center gap-3 py-1.5 mobile:gap-2.5"
            >
              <StepIcon look={look} />
              <span className={cx('min-w-0 text-[15px]/[22px] break-words', STEP_TEXT[look])}>
                <span className="sr-only">{STEP_STATUS[look]}</span>
                {entry.content}
              </span>
            </li>
          );
        })}
      </ol>
    </section>
  );
}
