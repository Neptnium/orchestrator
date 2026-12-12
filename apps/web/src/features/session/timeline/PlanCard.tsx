import { planProgress, type PlanEntryStatus } from '@app/protocol';
import { useId, useState } from 'react';
import { cx } from '../../../ui/cx';
import { Icon } from '../../../ui/Icon';
import { Spinner } from '../../../ui/Spinner';
import type { PlanItem } from './items';

/** Text classes of a step, by status (SPEC.md "Plan card"). */
const STEP_TEXT: Record<PlanEntryStatus, string> = {
  pending: 'text-ink-2',
  in_progress: 'text-ink',
  completed: 'text-ink-3 line-through decoration-white/25',
};

/** What a screen reader hears before a step, by status. */
const STEP_STATUS: Record<PlanEntryStatus, string> = {
  pending: 'Pending: ',
  in_progress: 'In progress: ',
  completed: 'Done: ',
};

/**
 * The 16px icon of a step: a dashed circle (pending), the blue spinner (in
 * progress), a green circle with a check (done).
 *
 * @param props - The step's status.
 * @returns The icon.
 */
function StepIcon({ status }: { status: PlanEntryStatus }) {
  if (status === 'in_progress') return <Spinner size={16} />;
  if (status === 'pending') {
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
 * toggles it.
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
        {item.entries.map((entry, index) => (
          <li
            key={index}
            aria-current={entry.status === 'in_progress' ? 'step' : undefined}
            className="flex min-h-9 items-center gap-3 py-1.5 mobile:gap-2.5"
          >
            <StepIcon status={entry.status} />
            <span className={cx('min-w-0 text-[15px]/[22px] break-words', STEP_TEXT[entry.status])}>
              <span className="sr-only">{STEP_STATUS[entry.status]}</span>
              {entry.content}
            </span>
          </li>
        ))}
      </ol>
    </section>
  );
}
