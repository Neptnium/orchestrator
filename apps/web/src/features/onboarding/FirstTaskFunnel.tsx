import {
  AGENT_ACCOUNTS_SETTINGS_PAGE_PATH,
  SOURCE_CONTROL_SETTINGS_PAGE_PATH,
  type OnboardingStep,
} from '@app/protocol';
import { Link } from '@tanstack/react-router';
import { Button } from '../../ui/Button';
import { openCreateProject } from '../projects/project-dialogs';
import { useDismissOnboarding, useOnboardingReadiness } from './queries';

const orderedSteps = ['project', 'repository', 'agent', 'task'] as const;

const labels = {
  project: 'Choose a project',
  repository: 'Get repository access',
  agent: 'Connect an agent account',
  task: 'Start a task',
} satisfies Record<(typeof orderedSteps)[number], string>;

const actionClass =
  'inline-flex min-h-[34px] items-center justify-center rounded-control border border-black/25 bg-ink px-3 text-ui font-semibold text-on-light shadow-primary hover:bg-white mobile:min-h-10';

function StepAction({ step }: { step: Exclude<OnboardingStep, { status: 'done' }> }) {
  switch (step.action) {
    case 'create_project':
      return (
        <Button variant="primary" touchTarget onClick={openCreateProject}>
          Create project
        </Button>
      );
    case 'source_control':
      return (
        <Link className={actionClass} to={SOURCE_CONTROL_SETTINGS_PAGE_PATH}>
          Open source control
        </Link>
      );
    case 'agent_accounts':
      return (
        <Link className={actionClass} to={AGENT_ACCOUNTS_SETTINGS_PAGE_PATH}>
          Open agent accounts
        </Link>
      );
    case 'start_task':
      return (
        <Link className={actionClass} to="/chat/new" state={{ onboardingExample: true }}>
          Draft a task
        </Link>
      );
    case undefined:
      return null;
  }
}

/**
 * Resumable first-task checklist shown on Home until finished or dismissed.
 * @param props - Callback to restore focus after the person skips setup.
 * @returns The Home card, or null once the user no longer needs it.
 */
export function FirstTaskFunnel({ onDismiss }: { onDismiss: () => void }) {
  const readiness = useOnboardingReadiness();
  const dismiss = useDismissOnboarding(onDismiss);
  const data = readiness.data;
  if (data?.dismissed) return null;
  const repository = data?.steps.repository;
  const repositoryHint =
    data?.steps.project.status === 'done' &&
    repository?.status === 'blocked' &&
    repository.action === undefined
      ? repository.reason
      : undefined;
  const remaining = orderedSteps.filter(
    (id) =>
      data?.steps[id].status !== 'done' && (id !== 'repository' || repositoryHint === undefined),
  );
  const current = remaining[0];
  if (current === undefined) return null;

  return (
    <section
      aria-labelledby="first-task-title"
      className="mb-5 rounded-xl border border-line-strong bg-surface px-5 py-4 mobile:px-4"
    >
      <h2 id="first-task-title" className="m-0 text-base font-semibold">
        {data?.steps.task.status === 'done' ? 'Finish setup' : 'Start your first task'}
      </h2>
      {data === undefined ? (
        readiness.isError ? (
          <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-ui">
            <span role="alert">Could not load your setup.</span>
            <Button touchTarget onClick={() => void readiness.refetch()}>
              Retry
            </Button>
          </div>
        ) : (
          <p role="status" className="mt-2 mb-0 text-ui text-ink-3">
            Checking your setup…
          </p>
        )
      ) : (
        <>
          <ol className="mt-4 mb-0 list-none space-y-3 p-0" aria-label="Setup steps">
            {remaining.map((id) => {
              const step = data.steps[id];
              const active = id === current;
              return (
                <li
                  key={id}
                  aria-current={active ? 'step' : undefined}
                  className="flex items-start gap-3 text-ui"
                >
                  <span
                    aria-hidden="true"
                    className={
                      active
                        ? 'mt-0.5 grid size-5 shrink-0 place-items-center rounded-full border border-ink text-ink'
                        : 'mt-0.5 grid size-5 shrink-0 place-items-center rounded-full border border-line-strong text-ink-3'
                    }
                  >
                    {active && <span className="size-1.5 rounded-full bg-ink" />}
                  </span>
                  <div className="min-w-0 flex-1">
                    <span className={active ? 'font-medium text-ink' : 'text-ink-3'}>
                      {labels[id]}
                    </span>
                    {active && step.status === 'blocked' && (
                      <p className="mt-0.5 mb-0 text-secondary break-words text-ink-3">
                        {step.reason}
                      </p>
                    )}
                  </div>
                </li>
              );
            })}
          </ol>
          {current === 'task' && repositoryHint !== undefined && (
            <p className="mt-3 mb-0 text-secondary text-ink-3">{repositoryHint}</p>
          )}
          {dismiss.isError && (
            <p role="alert" className="mt-3 mb-0 text-secondary">
              Could not save your preference. Try again.
            </p>
          )}
          <div className="mt-4 flex flex-wrap items-center justify-end gap-2 border-t border-line-strong pt-3">
            <Button
              touchTarget
              disabled={dismiss.isPending}
              onClick={() => {
                dismiss.mutate();
              }}
            >
              Skip
            </Button>
            {data.steps[current].status !== 'done' && <StepAction step={data.steps[current]} />}
          </div>
        </>
      )}
    </section>
  );
}
