import {
  CreateTaskSyncRuleSchema,
  TaskSyncItemSchema,
  TaskSyncOverviewSchema,
  TaskSyncRuleSchema,
  UpdateTaskSyncRuleSchema,
  type TaskSyncOverview,
} from '@app/protocol';
import type { FixtureContribution, MockApiOptions } from '../contracts.ts';
import { json, noContent } from '../responses.ts';
import { FIXTURE_NOW, fixtureId } from '../shared/ids.ts';
import { project } from '../shared/project.ts';
import { taskSyncOverview } from './data.ts';

declare module '../contracts.ts' {
  interface MockApiOptions {
    /** Alternative Task Sync page data: no tracker, no rules, read-only. */
    taskSyncData?: TaskSyncOverview;
  }
}

const base = `/api/projects/${project.id}/task-sync`;

function overview(options: Readonly<MockApiOptions>) {
  return options.taskSyncData ?? taskSyncOverview;
}

function escaped(path: string) {
  return path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export default {
  samples: [
    { name: 'task sync overview', schema: TaskSyncOverviewSchema, value: taskSyncOverview },
  ],
  routes: [
    {
      method: 'GET',
      path: base,
      respond: (_request, options) => json(200, overview(options)),
    },
    {
      method: 'POST',
      path: `${base}/rules`,
      respond: ({ body }, options) => {
        const input = CreateTaskSyncRuleSchema.parse(body);
        return json(
          201,
          TaskSyncRuleSchema.parse({
            ...input,
            id: fixtureId(110, 100 + overview(options).rules.length),
            projectId: project.id,
            createdBy: fixtureId(1, 1),
            createdAt: FIXTURE_NOW,
            updatedAt: FIXTURE_NOW,
            lastPolledAt: null,
            lastError: null,
          }),
        );
      },
    },
    {
      method: 'PATCH',
      path: new RegExp(`^${escaped(base)}/rules/([^/]+)$`),
      respond: ({ body }, options, match) => {
        const input = UpdateTaskSyncRuleSchema.parse(body);
        const rule = overview(options).rules.find(({ id }) => id === match[1]);
        if (rule === undefined) return json(404, { message: 'Rule not found' });
        return json(200, TaskSyncRuleSchema.parse({ ...rule, ...input, updatedAt: FIXTURE_NOW }));
      },
    },
    {
      method: 'DELETE',
      path: new RegExp(`^${escaped(base)}/rules/([^/]+)$`),
      respond: () => noContent(),
    },
    {
      method: 'POST',
      path: new RegExp(`^${escaped(base)}/rules/([^/]+)/sync$`),
      respond: (_request, options, match) => {
        const rule = overview(options).rules.find(({ id }) => id === match[1]);
        if (rule === undefined) return json(404, { message: 'Rule not found' });
        return json(200, { ...rule, lastPolledAt: FIXTURE_NOW, lastError: null });
      },
    },
    {
      method: 'POST',
      path: new RegExp(`^${escaped(base)}/items/([^/]+)/retry$`),
      respond: (_request, options, match) => {
        const item = overview(options).items.find(({ id }) => id === match[1]);
        if (item === undefined) return json(404, { message: 'Synced issue not found' });
        return json(
          200,
          TaskSyncItemSchema.parse({
            ...item,
            status: item.status === 'failed' ? 'queued' : item.status,
            readOnly: false,
            error: null,
          }),
        );
      },
    },
  ],
} satisfies FixtureContribution;
