import type {
  IssueTrackerKind,
  Project,
  TaskSyncError,
  TaskSyncItem,
  TaskSyncItemStatus,
  TaskSyncRule,
} from '@app/protocol';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useRef, useState } from 'react';
import { errorMessage } from '../../lib/http';
import { ContentPanel } from '../../shell/ContentPanel';
import { TopBar } from '../../shell/TopBar';
import { Button } from '../../ui/Button';
import { Card } from '../../ui/Card';
import { Icon } from '../../ui/Icon';
import { IconButton } from '../../ui/IconButton';
import { Modal } from '../../ui/Modal';
import { SectionHeader } from '../../ui/SectionHeader';
import { StatusDot } from '../../ui/StatusDot';
import type { StatusTone } from '../../ui/tone';
import { ChoiceMenu, LoadError, Loading } from '../automations/PageLayout';
import { openProjectSettings } from '../project-settings/open-request';
import { useProjects } from '../projects/queries';
import {
  deleteTaskSyncRule,
  fetchTaskSync,
  retryTaskSyncItem,
  syncTaskSyncRule,
  taskSyncKey,
} from './api';
import { RuleEditor } from './RuleEditor';

const TRACKER_NAMES: Record<IssueTrackerKind, string> = {
  github: 'GitHub',
  jira: 'Jira',
  linear: 'Linear',
};

/** Label and status hue of each synced issue status. */
export const ITEM_STATUSES: Record<TaskSyncItemStatus, { label: string; tone: StatusTone }> = {
  queued: { label: 'Queued', tone: 'idle' },
  started: { label: 'Working', tone: 'blue' },
  pull_request: { label: 'Pull request open', tone: 'violet' },
  merged: { label: 'Merged', tone: 'green' },
  closed: { label: 'Closed', tone: 'green' },
  failed: { label: 'Not started', tone: 'red' },
};

const ERROR_TITLES: Record<TaskSyncError['code'], string> = {
  tracker_missing: 'No tracker',
  tracker_unreachable: 'Tracker unreachable',
  permission_denied: 'Permission denied',
  session_not_created: 'Session not created',
  write_back_denied: 'Read-only',
  write_back_failed: 'Write-back failed',
};

const timeFormat = new Intl.DateTimeFormat('en', {
  month: 'short',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
});

function when(iso: string) {
  return <time dateTime={iso}>{timeFormat.format(new Date(iso))}</time>;
}

function ErrorLine({ error }: { error: TaskSyncError }) {
  return (
    <p className="text-meta text-red">
      <span className="font-medium">{ERROR_TITLES[error.code]}:</span> {error.message}
    </p>
  );
}

function DeleteRuleDialog({
  project,
  rule,
  onClose,
}: {
  project: Project;
  rule: TaskSyncRule;
  onClose: () => void;
}) {
  const client = useQueryClient();
  const cancel = useRef<HTMLButtonElement>(null);
  const remove = useMutation({
    mutationFn: () => deleteTaskSyncRule(project.id, rule.id),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: taskSyncKey(project.id) });
      onClose();
    },
  });
  return (
    <Modal
      open
      title="Delete rule?"
      onClose={onClose}
      initialFocusRef={cancel}
      dismissible={!remove.isPending}
      className="max-w-[440px] mobile:[&_button[aria-label=Close]]:min-h-10"
    >
      <p className="clip text-ui" title={rule.name}>
        {rule.name}
      </p>
      <p className="mt-1 text-secondary text-ink-3">
        This deletes the rule and its list of synced issues. The sessions it started are kept.
      </p>
      {remove.isError && (
        <p role="alert" className="mt-3 text-secondary text-red">
          {errorMessage(remove.error)}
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
          {remove.isPending ? 'Deleting…' : 'Delete rule'}
        </Button>
      </div>
    </Modal>
  );
}

function RuleRow({
  project,
  rule,
  canManage,
  onEdit,
}: {
  project: Project;
  rule: TaskSyncRule;
  canManage: boolean;
  onEdit: () => void;
}) {
  const client = useQueryClient();
  const refresh = () => client.invalidateQueries({ queryKey: taskSyncKey(project.id) });
  const sync = useMutation({
    mutationFn: () => syncTaskSyncRule(project.id, rule.id),
    onSettled: refresh,
  });
  const [deleting, setDeleting] = useState(false);
  const filters = [`Label “${rule.label}”`];
  if (rule.assignee !== null) filters.push(`assigned to ${rule.assignee}`);
  const writes = [
    rule.writeBack.commentOnStart && 'comments when work starts',
    rule.writeBack.commentOnPullRequest && 'links the pull request',
    rule.writeBack.closeOnMerge && 'closes when merged',
  ].filter((value) => value !== false);
  return (
    <Card as="li" className="flex min-w-0 flex-col gap-1.5 px-4 py-3">
      <div className="flex min-w-0 items-center gap-2">
        <StatusDot tone={rule.enabled ? 'green' : 'idle'} />
        <h3 className="min-w-0 flex-1 truncate text-ui font-medium" title={rule.name}>
          {rule.name}
        </h3>
        {!rule.enabled && <span className="text-meta text-ink-3">Paused</span>}
        {canManage && (
          <div className="flex flex-none items-center gap-0.5">
            <IconButton
              icon="refresh"
              label={`Check now: ${rule.name}`}
              size={28}
              disabled={sync.isPending || !rule.enabled}
              onClick={() => {
                sync.mutate();
              }}
            />
            <IconButton icon="wrench" label={`Edit ${rule.name}`} size={28} onClick={onEdit} />
            <IconButton
              icon="trash"
              label={`Delete ${rule.name}`}
              size={28}
              onClick={() => {
                setDeleting(true);
              }}
            />
          </div>
        )}
      </div>
      <p className="min-w-0 text-secondary text-ink-2">
        {filters.join(', ')}
        {writes.length > 0 && <span className="text-ink-3"> · {writes.join(', ')}</span>}
      </p>
      <p className="text-meta text-ink-3">
        Every {rule.pollMinutes} min
        {rule.lastPolledAt !== null && <> · last checked {when(rule.lastPolledAt)}</>}
      </p>
      {rule.lastError !== null && <ErrorLine error={rule.lastError} />}
      {sync.isError && (
        <p role="alert" className="text-meta text-red">
          {errorMessage(sync.error)}
        </p>
      )}
      {deleting && (
        <DeleteRuleDialog
          project={project}
          rule={rule}
          onClose={() => {
            setDeleting(false);
          }}
        />
      )}
    </Card>
  );
}

function ItemRow({
  project,
  item,
  ruleName,
  canManage,
}: {
  project: Project;
  item: TaskSyncItem;
  ruleName: string;
  canManage: boolean;
}) {
  const client = useQueryClient();
  const retry = useMutation({
    mutationFn: () => retryTaskSyncItem(project.id, item.id),
    onSettled: () => client.invalidateQueries({ queryKey: taskSyncKey(project.id) }),
  });
  const status = ITEM_STATUSES[item.status];
  const retryable = item.status === 'failed' || (item.error !== null && item.status !== 'queued');
  return (
    <li className="flex min-w-0 flex-col gap-1 border-b border-line px-1 py-3 last:border-b-0">
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
        <a
          href={item.issue.url}
          target="_blank"
          rel="noreferrer noopener"
          className="flex min-w-0 flex-1 items-center gap-2 text-ui hover:underline mobile:min-h-10"
          title={item.issue.title}
        >
          <span className="flex-none font-mono text-secondary text-ink-3">{item.issue.key}</span>
          <span className="min-w-0 truncate">{item.issue.title || 'Untitled issue'}</span>
          <Icon name="external" size={12} className="flex-none text-ink-3" />
        </a>
        <span className="flex flex-none items-center gap-1.5 text-secondary text-ink-2">
          <StatusDot tone={status.tone} />
          {status.label}
        </span>
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-meta text-ink-3">
        <span className="truncate">{ruleName}</span>
        <span>{when(item.createdAt)}</span>
        {item.sessionId !== null && (
          <Link
            to="/sessions/$sessionId"
            params={{ sessionId: item.sessionId }}
            className="text-ink-2 hover:underline mobile:min-h-10 mobile:content-center"
          >
            Open session
          </Link>
        )}
        {item.pullRequestUrl !== null && (
          <a
            href={item.pullRequestUrl}
            target="_blank"
            rel="noreferrer noopener"
            className="text-ink-2 hover:underline mobile:min-h-10 mobile:content-center"
          >
            Pull request
          </a>
        )}
        {item.readOnly && <span>Read-only on the tracker</span>}
      </div>
      {item.error !== null && (
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
          <ErrorLine error={item.error} />
          {canManage && retryable && (
            <Button
              icon="refresh"
              className="mobile:min-h-10"
              disabled={retry.isPending}
              aria-label={`Retry ${item.issue.key}`}
              onClick={() => {
                retry.mutate();
              }}
            >
              Retry
            </Button>
          )}
        </div>
      )}
      {retry.isError && (
        <p role="alert" className="text-meta text-red">
          {errorMessage(retry.error)}
        </p>
      )}
    </li>
  );
}

function ProjectTaskSync({ project }: { project: Project }) {
  const query = useQuery({
    queryKey: taskSyncKey(project.id),
    queryFn: () => fetchTaskSync(project.id),
    refetchInterval: 30_000,
  });
  const [editing, setEditing] = useState<TaskSyncRule | 'new' | null>(null);
  if (query.isPending) return <Loading label="Loading Task Sync" />;
  if (query.isError) {
    return <LoadError error={query.error} feature="Task Sync" retry={() => void query.refetch()} />;
  }
  const { tracker, canManage, rules, items } = query.data;
  if (tracker === null) {
    return (
      <Card className="flex flex-col items-start gap-3 px-5 py-5">
        <h2 className="text-ui font-medium">Link an issue tracker first</h2>
        <p className="max-w-[560px] text-secondary text-ink-3">
          Task Sync reads issues from the project’s GitHub, Jira or Linear tracker. Issues that
          carry a rule’s label become agent tasks, and the issue follows the work.
        </p>
        <Button
          icon="gear"
          className="mobile:min-h-10"
          onClick={() => {
            openProjectSettings(project.id, 'issue-tracker');
          }}
        >
          Issue tracker settings
        </Button>
      </Card>
    );
  }
  const names = new Map(rules.map((rule) => [rule.id, rule.name]));
  return (
    <div className="flex min-w-0 flex-col gap-6">
      <section className="flex min-w-0 flex-col gap-2">
        <SectionHeader
          title="Rules"
          level={2}
          actions={
            canManage && (
              <Button
                variant="primary"
                icon="plus"
                className="mobile:min-h-10"
                onClick={() => {
                  setEditing('new');
                }}
              >
                New rule
              </Button>
            )
          }
        />
        <p className="text-secondary text-ink-3">
          {TRACKER_NAMES[tracker]} issues with a rule’s label become worker sessions.
        </p>
        {rules.length === 0 ? (
          <p className="py-3 text-secondary text-ink-3">
            No rules yet.{' '}
            {canManage
              ? 'Create one to hand labelled issues to agents.'
              : 'A project admin can create one.'}
          </p>
        ) : (
          <ul className="grid min-w-0 gap-2">
            {rules.map((rule) => (
              <RuleRow
                key={rule.id}
                project={project}
                rule={rule}
                canManage={canManage}
                onEdit={() => {
                  setEditing(rule);
                }}
              />
            ))}
          </ul>
        )}
      </section>
      <section className="flex min-w-0 flex-col gap-2">
        <SectionHeader title="Synced issues" level={2} />
        {items.length === 0 ? (
          <p className="py-3 text-secondary text-ink-3">
            No issues synced yet. Matching issues appear here with their session and pull request.
          </p>
        ) : (
          <ul aria-label="Synced issues" className="min-w-0">
            {items.map((item) => (
              <ItemRow
                key={item.id}
                project={project}
                item={item}
                ruleName={names.get(item.ruleId) ?? 'Deleted rule'}
                canManage={canManage}
              />
            ))}
          </ul>
        )}
      </section>
      {editing !== null && (
        <RuleEditor
          project={project}
          tracker={tracker}
          rule={editing === 'new' ? undefined : editing}
          onClose={() => {
            setEditing(null);
          }}
        />
      )}
    </div>
  );
}

/**
 * Task Sync: a project's rules that turn labelled tracker issues into worker
 * sessions, and the issues they synced with their session, pull request,
 * status and errors.
 *
 * @returns The page.
 */
export function TaskSyncPage() {
  const query = useProjects();
  const [selected, setSelected] = useState<string>();
  const projects = query.data ?? [];
  const project =
    projects.find(({ id }) => id === selected) ??
    projects.find(({ archivedAt }) => archivedAt === null) ??
    projects[0];
  return (
    <>
      <TopBar page={{ kind: 'page' }}>
        <h1 className="text-[18px] font-semibold">Task Sync</h1>
      </TopBar>
      <ContentPanel className="overflow-y-auto">
        <div className="mx-auto w-full max-w-[1160px] min-w-0 px-6 py-5 mobile:px-4 mobile:py-4">
          {query.isPending && <Loading label="Loading projects" />}
          {query.isError && project === undefined && (
            <LoadError error={query.error} feature="Projects" retry={() => void query.refetch()} />
          )}
          {query.isSuccess && project === undefined && (
            <p className="text-secondary text-ink-3">Create a project to use Task Sync.</p>
          )}
          {project !== undefined && (
            <>
              <div className="mb-4 flex min-w-0 items-center gap-3">
                <span className="text-secondary text-ink-3">Project</span>
                <ChoiceMenu
                  label="Project"
                  value={project.id}
                  items={projects.map(({ id, name, archivedAt }) => ({
                    value: id,
                    label: archivedAt === null ? name : `${name} (archived)`,
                  }))}
                  onSelect={setSelected}
                />
              </div>
              <ProjectTaskSync key={project.id} project={project} />
            </>
          )}
        </div>
      </ContentPanel>
    </>
  );
}
