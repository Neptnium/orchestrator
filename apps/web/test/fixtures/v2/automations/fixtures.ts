import {
  ArtifactListQuerySchema,
  AutomationApiErrorSchema,
  AutomationRunListQuerySchema,
  AutomationRunSchema,
  AutomationSchema,
  CreateAutomationRequestSchema,
  SchedulePreviewRequestSchema,
  SchedulePreviewSchema,
  UpdateAutomationRequestSchema,
  hasAutomationRunIntervalElapsed,
  type Artifact,
  type Automation,
} from '@app/protocol';
import type { FixtureContribution, MockApiOptions } from '../contracts.ts';
import { error, json, noContent } from '../responses.ts';
import { FIXTURE_NOW, fixtureId, fixtureTime } from '../shared/ids.ts';
import { project } from '../shared/project.ts';
import { assets, automations, histories, preview, samples } from './data.ts';

declare module '../contracts.ts' {
  interface MockApiOptions {
    /** Alternative schedules, e.g. an empty project. */
    scheduledAutomationData?: Automation[];
    /** Alternative file metadata, e.g. an empty project. */
    artifactData?: Artifact[];
    /** A deployment state for screenshot and component scenarios. */
    scheduledFeatureState?: 'unavailable' | 'error';
  }
}

function records(options: Readonly<MockApiOptions>) {
  return options.scheduledAutomationData ?? automations;
}

function availability(options: Readonly<MockApiOptions>) {
  if (options.scheduledFeatureState === 'unavailable')
    return error(404, 'Not Found', 'Not configured');
  if (options.scheduledFeatureState === 'error')
    return error(503, 'Unavailable', 'Service temporarily unavailable');
  return undefined;
}

function cursorPage<T extends { id: string }>(rows: T[], limit: number, before?: string) {
  const start = before === undefined ? 0 : rows.findIndex(({ id }) => id === before) + 1;
  return { rows: rows.slice(start, start + limit), hasMore: rows.length > start + limit };
}

export default {
  samples,
  routes: [
    {
      method: 'GET',
      path: '/api/automations',
      respond: ({ searchParams }, options) =>
        availability(options) ??
        json(
          200,
          records(options).filter(({ projectId }) => projectId === searchParams.get('projectId')),
        ),
    },
    {
      method: 'POST',
      path: `/api/projects/${project.id}/automations`,
      respond: ({ body }, options) => {
        const input = CreateAutomationRequestSchema.parse(body);
        const row = AutomationSchema.parse({
          ...input,
          schedule: input.schedule ?? null,
          event: input.event ?? null,
          id: fixtureId(60, 100 + records(options).length),
          projectId: project.id,
          nextRunAt: input.enabled && input.schedule !== undefined ? preview.nextRuns[0] : null,
          lastRun: null,
          createdAt: FIXTURE_NOW,
          updatedAt: FIXTURE_NOW,
        });
        return json(201, row);
      },
    },
    {
      method: 'PATCH',
      path: /^\/api\/automations\/([^/]+)$/,
      respond: ({ body }, options, [, id]) => {
        const row = records(options).find((row) => row.id === id);
        if (row === undefined) return error(404, 'Not Found', 'Automation not found');
        const patch = UpdateAutomationRequestSchema.parse(body);
        const updated = {
          ...row,
          ...patch,
          // A schedule and an event trigger replace each other.
          ...(patch.event === undefined ? {} : { schedule: null }),
          ...(patch.schedule === undefined ? {} : { event: null }),
          updatedAt: FIXTURE_NOW,
        };
        return json(
          200,
          AutomationSchema.parse({
            ...updated,
            nextRunAt:
              updated.enabled && updated.schedule !== null
                ? (row.nextRunAt ?? preview.nextRuns[0])
                : null,
          }),
        );
      },
    },
    {
      method: 'DELETE',
      path: /^\/api\/automations\/([^/]+)$/,
      respond: (_request, options, [, id]) =>
        records(options).some((row) => row.id === id)
          ? noContent()
          : error(404, 'Not Found', 'Automation not found'),
    },
    {
      method: 'POST',
      path: '/api/automations/preview',
      respond: ({ body }, options) => {
        const input = SchedulePreviewRequestSchema.parse(body);
        const times =
          input.schedule.cron === '0 */6 * * *'
            ? [420, 780, 1140].map((minute) => fixtureTime(minute))
            : preview.nextRuns;
        return (
          availability(options) ??
          json(
            200,
            SchedulePreviewSchema.parse({
              nextRuns: times.slice(0, input.count),
            }),
          )
        );
      },
    },
    {
      method: 'GET',
      path: /^\/api\/automations\/([^/]+)\/runs$/,
      respond: ({ searchParams }, options, [, id]) => {
        if (id === undefined) return error(404, 'Not Found', 'Automation not found');
        const { limit, before } = AutomationRunListQuerySchema.parse(
          Object.fromEntries(searchParams),
        );
        const page = cursorPage(histories[id] ?? [], limit, before);
        return availability(options) ?? json(200, { runs: page.rows, hasMore: page.hasMore });
      },
    },
    {
      method: 'POST',
      path: /^\/api\/automations\/([^/]+)\/run$/,
      respond: (_request, options, [, id]) => {
        const row = records(options).find((row) => row.id === id);
        if (row === undefined) return error(404, 'Not Found', 'Automation not found');
        if (row.lastRun?.status === 'running' || row.lastRun?.status === 'starting') {
          return json(
            409,
            AutomationApiErrorSchema.parse({
              statusCode: 409,
              error: 'Conflict',
              message: 'A run is already in progress',
              code: 'run_in_progress',
            }),
          );
        }
        const previousStart =
          histories[row.id]?.find(({ status }) => status !== 'skipped')?.startedAt ?? null;
        if (!hasAutomationRunIntervalElapsed(previousStart, FIXTURE_NOW)) {
          return json(
            409,
            AutomationApiErrorSchema.parse({
              statusCode: 409,
              error: 'Conflict',
              message: 'Automation run started too recently',
              code: 'run_too_soon',
            }),
          );
        }
        return json(
          201,
          AutomationRunSchema.parse({
            id: fixtureId(61, 10000),
            automationId: id,
            trigger: 'manual',
            scheduledFor: FIXTURE_NOW,
            startedAt: FIXTURE_NOW,
            finishedAt: null,
            sessionId: null,
            status: 'starting',
            reason: null,
            message: null,
          }),
        );
      },
    },
    {
      method: 'GET',
      path: '/api/artifacts',
      respond: ({ searchParams }, options) => {
        const { projectId, sessionId, limit, before } = ArtifactListQuerySchema.parse(
          Object.fromEntries(searchParams),
        );
        const selected = (options.artifactData ?? assets).filter(
          (asset) =>
            (projectId === undefined || (asset.projectId ?? 'none') === projectId) &&
            (sessionId === undefined || asset.sessionId === sessionId),
        );
        const page = cursorPage(selected, limit, before);
        return availability(options) ?? json(200, { artifacts: page.rows, hasMore: page.hasMore });
      },
    },
  ],
} satisfies FixtureContribution;
