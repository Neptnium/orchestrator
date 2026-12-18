/*
 * The layout of the starter tiles and of the "New automation" menu follows
 * agent-orchestrator, frontend/src/renderer/components/AutomationsView.tsx
 * (TemplateGrid, TemplateTile, NewAutomationMenu), Copyright 2026 Untrivial,
 * Apache-2.0 (see NOTICE). Reimplemented with this app's primitives and tokens.
 */
import { AutomationEventTriggerSchema } from '@app/protocol';
import { Button } from '../../ui/Button';
import { Icon } from '../../ui/Icon';
import { Menu } from '../../ui/Menu';
import { AUTOMATION_STARTERS, type AutomationStarter } from './starters';
import { describeEventTrigger, describeSchedule } from './format';

/** Menu value of the blank choice; starters use their own id. */
const BLANK = 'blank';

/**
 * Says when a starter runs, in the words of the automation list.
 * @param starter - The starter.
 * @returns For example "At 09:00 on Monday to Friday" or "On CI failed".
 */
function whenItRuns(starter: AutomationStarter): string {
  const { trigger } = starter;
  return trigger.kind === 'schedule'
    ? describeSchedule(trigger.cron)
    : describeEventTrigger(AutomationEventTriggerSchema.parse(trigger.event)).events;
}

/**
 * The tiles of the empty Automations page: one per starter. Picking one opens
 * the editor prefilled, and nothing exists until the user saves.
 * @param props - The pick handler.
 * @returns The starter section.
 */
export function StarterGrid({ onPick }: { onPick: (starter: AutomationStarter) => void }) {
  return (
    <section aria-labelledby="automation-starters" className="mt-4">
      <h3 id="automation-starters" className="text-ui font-medium">
        Start from a template
      </h3>
      <p className="mt-1 mb-3 text-secondary text-ink-3">
        Each one opens the editor with a prompt and a trigger to read and change. Nothing is created
        until you save.
      </p>
      <ul className="grid grid-cols-1 gap-3 min-[700px]:grid-cols-2 min-[1000px]:grid-cols-3">
        {AUTOMATION_STARTERS.map((starter) => (
          <li key={starter.id} className="flex">
            <button
              type="button"
              aria-label={starter.title}
              onClick={() => {
                onPick(starter);
              }}
              className="group flex min-h-[132px] w-full min-w-0 flex-col items-start gap-3 rounded-card border border-line bg-surface p-4 text-left transition-colors hover:border-line-strong hover:bg-surface-2 motion-reduce:transition-none mobile:min-h-10"
            >
              <Icon
                name={starter.icon}
                size={18}
                className="shrink-0 text-ink-3 group-hover:text-ink"
              />
              <span className="flex min-w-0 flex-col">
                <span className="text-ui font-medium">{starter.title}</span>
                <span className="mt-1 text-pretty text-secondary text-ink-3">
                  {starter.description}
                </span>
              </span>
              <span className="mt-auto flex min-w-0 items-center gap-1.5 text-meta text-ink-3">
                <Icon
                  name={starter.trigger.kind === 'schedule' ? 'automations' : 'route'}
                  size={12}
                  className="shrink-0"
                />
                <span className="clip" title={whenItRuns(starter)}>
                  {whenItRuns(starter)}
                </span>
              </span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

/**
 * The page's one primary action: a blank automation, or one of the starters.
 * @param props - Whether it is disabled (and why), and the two choices.
 * @returns The "New automation" menu button.
 */
export function NewAutomationMenu({
  disabled,
  reason,
  onBlank,
  onPick,
}: {
  disabled: boolean;
  reason: string | undefined;
  onBlank: () => void;
  onPick: (starter: AutomationStarter) => void;
}) {
  return (
    <Menu
      label="New automation"
      placement="bottom-end"
      className="min-w-[300px] max-w-[min(360px,90vw)] mobile:[&_[role=menuitem]]:min-h-10"
      items={[
        { value: BLANK, label: 'Blank automation', leading: <Icon name="plus" size={16} /> },
        ...AUTOMATION_STARTERS.map((starter) => ({
          value: starter.id,
          label: starter.title,
          description: whenItRuns(starter),
          leading: <Icon name={starter.icon} size={16} />,
        })),
      ]}
      onSelect={(value) => {
        const starter = AUTOMATION_STARTERS.find(({ id }) => id === value);
        if (starter === undefined) onBlank();
        else onPick(starter);
      }}
      renderTrigger={(props) => (
        <Button
          {...props}
          variant="primary"
          icon="plus"
          disabled={disabled}
          title={reason}
          touchTarget
        >
          New automation
          <Icon name="chevron-down" size={14} />
        </Button>
      )}
    />
  );
}
