import { useOrganizationAccess } from '../organizations/access';
import { MAX_AUTOMATIONS_PER_PROJECT, type Automation, type Project } from '@app/protocol';
import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { formatDateTime } from '../../lib/format';
import { Button } from '../../ui/Button';
import { IconButton } from '../../ui/IconButton';
import { Modal } from '../../ui/Modal';
import { Toggle } from '../../ui/Toggle';
import { AutomationEditor } from './AutomationEditor';
import { LoadError, Loading, PageLayout } from './PageLayout';
import { RunHistory, RunStatus } from './RunHistory';
import {
  automationError,
  deleteAutomation,
  fetchAutomations,
  runAutomation,
  updateAutomation,
} from './api';
import { NewAutomationMenu, StarterGrid } from './StarterPicker';
import type { AutomationStarter } from './starters';
import { describeEventTrigger, describeSchedule, scheduleTime } from './format';

type Dialog =
  | { kind: 'new'; starter?: AutomationStarter; fromTile?: boolean }
  | { kind: 'edit' | 'history' | 'delete'; automation: Automation };

function DeleteDialog({
  automation,
  client,
  onClose,
  onDeleted,
}: {
  automation: Automation;
  client: QueryClient;
  onClose: () => void;
  onDeleted: () => void;
}) {
  const cancel = useRef<HTMLButtonElement>(null);
  const remove = useMutation({
    mutationFn: () => deleteAutomation(automation.id),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: ['automations', automation.projectId] });
      onDeleted();
    },
  });
  return (
    <Modal
      open
      title="Delete automation?"
      onClose={onClose}
      initialFocusRef={cancel}
      dismissible={!remove.isPending}
      className="max-w-[440px] mobile:[&_button[aria-label=Close]]:min-h-10"
    >
      <p className="clip text-ui" title={automation.name}>
        {automation.name}
      </p>
      <p className="mt-1 text-secondary text-ink-3">
        This deletes the automation and its run history. The sessions it created are kept.
      </p>
      {remove.isError && (
        <p role="alert" className="mt-3 text-secondary text-red">
          {automationError(remove.error)}
        </p>
      )}
      <div className="mt-4 flex justify-end gap-2">
        <Button
          ref={cancel}
          className="mobile:min-h-10"
          disabled={remove.isPending}
          onClick={onClose}
        >
          Cancel
        </Button>
        <Button
          variant="primary"
          className="mobile:min-h-10"
          disabled={remove.isPending}
          onClick={() => {
            remove.mutate();
          }}
        >
          {remove.isPending ? 'Deleting…' : 'Delete automation'}
        </Button>
      </div>
    </Modal>
  );
}

function AutomationRow({
  automation,
  open,
  client,
  canEdit,
  canRun,
}: {
  automation: Automation;
  canEdit: boolean;
  canRun: boolean;
  open: (dialog: Dialog) => void;
  client: QueryClient;
}) {
  const { id, name, schedule, event, lastRun, nextRunAt, enabled, projectId } = automation;
  const refresh = () => client.invalidateQueries({ queryKey: ['automations', projectId] });
  const action = useMutation({
    mutationFn: async (change: { enabled: boolean } | 'run') => {
      if (change === 'run') {
        await runAutomation(id);
      } else {
        await updateAutomation(id, change);
      }
    },
    onSuccess: async (_, change) => {
      await Promise.all([
        refresh(),
        change === 'run' && client.invalidateQueries({ queryKey: ['automation-runs', id] }),
      ]);
    },
  });
  const eventSummary = event === null ? null : describeEventTrigger(event);
  const description =
    schedule === null ? (eventSummary?.events ?? 'No trigger') : describeSchedule(schedule.cron);
  return (
    <li className="border-b border-line py-3 mobile:rounded-card mobile:border mobile:bg-surface mobile:p-3.5">
      <div className="grid min-w-0 grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)_minmax(0,1fr)_auto] items-center gap-x-4 gap-y-3 max-[1000px]:grid-cols-2">
        <div className="grid min-w-0 gap-0.5 mobile:col-span-2">
          {canEdit ? (
            <button
              type="button"
              className="clip w-fit max-w-full rounded-control text-left text-ui font-semibold hover:underline mobile:min-h-10"
              aria-label={`Edit ${name}`}
              title={name}
              onClick={() => {
                open({ kind: 'edit', automation });
              }}
            >
              {name}
            </button>
          ) : (
            <span className="clip font-semibold">{name}</span>
          )}
          <span className="clip text-secondary text-ink-2" title={description}>
            {description}
          </span>
          {schedule === null ? (
            eventSummary !== null && (
              <span className="clip text-meta text-ink-3" title={eventSummary.filters}>
                {eventSummary.filters}
              </span>
            )
          ) : (
            <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 text-meta text-ink-3">
              <code className="mono clip min-w-0 max-w-full" title={schedule.cron}>
                {schedule.cron}
              </code>
              <span className="clip" title={schedule.timeZone}>
                {schedule.timeZone}
              </span>
            </div>
          )}
        </div>
        <div className="min-w-0">
          <p className="text-meta text-ink-3">Next run</p>
          {schedule === null || nextRunAt === null ? (
            <p className="text-secondary text-ink-2">
              {!enabled ? 'Paused' : schedule === null ? 'On the next event' : 'Not scheduled'}
            </p>
          ) : (
            <time
              className="clip block text-secondary text-ink-2"
              dateTime={nextRunAt}
              title={scheduleTime(nextRunAt, schedule.timeZone)}
            >
              {scheduleTime(nextRunAt, schedule.timeZone)}
            </time>
          )}
        </div>
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="text-meta text-ink-3">Last run</span>
            {lastRun !== null && <RunStatus status={lastRun.status} />}
          </div>
          {lastRun === null ? (
            <p className="text-secondary text-ink-2">Never</p>
          ) : (
            <time
              className="clip block text-secondary text-ink-2"
              dateTime={lastRun.scheduledFor}
              title={formatDateTime(lastRun.scheduledFor)}
            >
              {formatDateTime(lastRun.scheduledFor)}
            </time>
          )}
        </div>
        <div className="flex min-w-0 flex-wrap items-center gap-1 min-[1001px]:justify-end mobile:col-span-2 mobile:justify-between">
          {canEdit && (
            <Toggle
              label={`Enable ${name}`}
              checked={enabled}
              onCheckedChange={(checked) => {
                action.mutate({ enabled: checked });
              }}
              disabled={action.isPending}
              className="relative mobile:before:absolute mobile:before:inset-x-0 mobile:before:-inset-y-2"
            />
          )}
          {canRun && (
            <Button
              className="mobile:min-h-10"
              icon="play"
              disabled={action.isPending}
              onClick={() => {
                action.mutate('run');
              }}
              aria-label={`Run now: ${name}`}
            >
              Run now
            </Button>
          )}
          <IconButton
            className="mobile:size-10"
            icon="list"
            label={`Run history: ${name}`}
            title="Run history"
            onClick={() => {
              open({ kind: 'history', automation });
            }}
          />
          {canEdit && (
            <IconButton
              className="mobile:size-10"
              icon="trash"
              label={`Delete ${name}`}
              title="Delete"
              onClick={() => {
                open({ kind: 'delete', automation });
              }}
            />
          )}
        </div>
      </div>
      {action.isError && (
        <p role="alert" className="mt-2 text-secondary text-red">
          {automationError(action.error)}
        </p>
      )}
      {action.isSuccess && action.variables === 'run' && (
        <p role="status" className="mt-2 text-secondary text-ink-3">
          Run requested.
        </p>
      )}
    </li>
  );
}

function ProjectAutomations({ project }: { project: Project }) {
  const access = useOrganizationAccess(project.organizationId);
  const reason = access('project.automations.manage');
  const canEdit = reason === null;
  const canRun = access('session.create') === null;
  const [dialog, open] = useState<Dialog | null>(null);
  const close = () => {
    open(null);
  };
  const heading = useRef<HTMLHeadingElement>(null);
  const focusHeading = useRef(false);
  useEffect(() => {
    if (dialog === null && focusHeading.current) {
      focusHeading.current = false;
      heading.current?.focus();
    }
  }, [dialog]);
  const client = useQueryClient();
  const query = useQuery({
    queryKey: ['automations', project.id],
    queryFn: () => fetchAutomations(project.id),
    refetchInterval: (state) => (state.state.error === null ? 15_000 : false),
    retry: false,
  });
  const rows = query.data ?? [];
  const atLimit = rows.length >= MAX_AUTOMATIONS_PER_PROJECT;

  return (
    <>
      <div className="flex flex-wrap items-center gap-2 border-b border-line pb-3">
        <h2 className="min-w-0 flex-1 text-[15px] font-semibold" tabIndex={-1} ref={heading}>
          Schedules
        </h2>
        {query.data !== undefined && (
          <>
            <span
              className="num text-meta text-ink-3"
              aria-label={`${String(rows.length)} of ${String(MAX_AUTOMATIONS_PER_PROJECT)} automations`}
            >
              {rows.length} / {MAX_AUTOMATIONS_PER_PROJECT}
            </span>
            <NewAutomationMenu
              disabled={atLimit || !canEdit}
              reason={reason ?? undefined}
              onBlank={() => {
                open({ kind: 'new' });
              }}
              onPick={(starter) => {
                open({ kind: 'new', starter });
              }}
            />
          </>
        )}
        {atLimit && (
          <p className="w-full text-secondary text-ink-3">
            This project has reached its limit of {MAX_AUTOMATIONS_PER_PROJECT} automations.
          </p>
        )}
      </div>
      {query.isPending && <Loading label="Loading automations" />}
      {query.isError && (
        <LoadError error={query.error} feature="Automations" retry={() => void query.refetch()} />
      )}
      {query.isSuccess && rows.length === 0 && (
        <>
          <p className="py-4 text-secondary text-ink-3">
            Automations run prompts in this project on a schedule, or when a pull request, a session
            or another automation does something.
          </p>
          {canEdit && (
            <StarterGrid
              onPick={(starter) => {
                open({ kind: 'new', starter, fromTile: true });
              }}
            />
          )}
        </>
      )}
      {rows.length > 0 && (
        <ul aria-label="Schedules" className="mobile:mt-3 mobile:grid mobile:gap-2">
          {rows.map((row) => (
            <AutomationRow
              key={row.id}
              automation={row}
              open={open}
              client={client}
              canEdit={canEdit}
              canRun={canRun}
            />
          ))}
        </ul>
      )}
      {canEdit && (dialog?.kind === 'new' || dialog?.kind === 'edit') && (
        <AutomationEditor
          project={project}
          automation={dialog.kind === 'edit' ? dialog.automation : undefined}
          starter={dialog.kind === 'new' ? dialog.starter : undefined}
          onSaved={() => {
            // Saving the first automation removes the tiles the dialog would return focus to.
            if (dialog.kind === 'new' && dialog.fromTile === true) focusHeading.current = true;
          }}
          onClose={close}
          client={client}
        />
      )}
      {dialog?.kind === 'history' && <RunHistory automation={dialog.automation} onClose={close} />}
      {canEdit && dialog?.kind === 'delete' && (
        <DeleteDialog
          automation={dialog.automation}
          onClose={close}
          client={client}
          onDeleted={() => {
            focusHeading.current = true;
            close();
          }}
        />
      )}
    </>
  );
}

/**
 * Sidebar destination for a project's scheduled prompts.
 * @returns The automations page.
 */
export function AutomationsPage() {
  return (
    <PageLayout title="Automations">
      {(project) => <ProjectAutomations key={project.id} project={project} />}
    </PageLayout>
  );
}
