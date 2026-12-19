import { z } from 'zod';
import { AgentDriverIdSchema, IdSchema, TimestampSchema } from './common.js';
import { SessionRoleSchema } from './session-meta.js';

/** Organization-wide list of what agents are doing now. */
export const AGENT_JOBS_ROUTE = '/api/organizations/:id/jobs';

/** Counts of the jobs list, for the sidebar badge. */
export const AGENT_JOBS_SUMMARY_ROUTE = '/api/organizations/:id/jobs/summary';

/**
 * Builds the jobs list path of an organization.
 * @param organizationId - The caller's current organization.
 * @returns The path of {@link AGENT_JOBS_ROUTE}.
 */
export function agentJobsPath(organizationId: string): string {
  return AGENT_JOBS_ROUTE.replace(':id', encodeURIComponent(organizationId));
}

/**
 * Builds the jobs summary path of an organization.
 * @param organizationId - The caller's current organization.
 * @returns The path of {@link AGENT_JOBS_SUMMARY_ROUTE}.
 */
export function agentJobsSummaryPath(organizationId: string): string {
  return AGENT_JOBS_SUMMARY_ROUTE.replace(':id', encodeURIComponent(organizationId));
}

/**
 * Groups of the jobs page, in display order:
 * - `running`: a turn in progress;
 * - `waiting`: a turn or session waiting for a human (a permission prompt, a
 *   question to the user, a resource request, a merge request);
 * - `queued`: a prompt accepted by the runner whose turn has not started;
 * - `scheduled`: an automation run in progress or due within the next hour;
 * - `review`: a pull request review requested or running.
 */
export const AGENT_JOB_GROUPS = ['running', 'waiting', 'queued', 'scheduled', 'review'] as const;

/** Group of a job, see {@link AGENT_JOB_GROUPS}. */
export const AgentJobGroupSchema = z.enum(AGENT_JOB_GROUPS);

/** Group of a job, see {@link AGENT_JOB_GROUPS}. */
export type AgentJobGroup = z.infer<typeof AgentJobGroupSchema>;

/**
 * What a job is:
 * - `turn`: a running turn;
 * - `permission`: a turn waiting for a permission answer;
 * - `input`: an agent waiting for the user's answer;
 * - `resource`: a pending sandbox resource request;
 * - `merge`: a pending merge request (a person's or the agent's in `ask` mode);
 * - `prompt`: a queued prompt;
 * - `automation_run`: an automation run in progress;
 * - `automation_next`: an automation's next scheduled run;
 * - `review`: a pull request review.
 */
export const AgentJobKindSchema = z.enum([
  'turn',
  'permission',
  'input',
  'resource',
  'merge',
  'prompt',
  'automation_run',
  'automation_next',
  'review',
]);

/** Kind of a job, see {@link AgentJobKindSchema}. */
export type AgentJobKind = z.infer<typeof AgentJobKindSchema>;

/** The actions the caller may take on a job, each through an existing route. */
export const AgentJobActionsSchema = z.object({
  /** `POST /api/sessions/:id/cancel` stops the running turn. */
  stopTurn: z.boolean(),
  /** `DELETE /api/sessions/:id/prompts/:commandId` removes the queued prompt. */
  cancelPrompt: z.boolean(),
  /** `PATCH /api/automations/:id` with `{ enabled: false }` pauses the automation. */
  pauseAutomation: z.boolean(),
});

/** Allowed row actions, see {@link AgentJobActionsSchema}. */
export type AgentJobActions = z.infer<typeof AgentJobActionsSchema>;

/** One row of the jobs page. */
export const AgentJobSchema = z.object({
  /** Stable key: kind and source id (`turn:<sessionId>`, `prompt:<commandId>`). */
  id: z.string(),
  group: AgentJobGroupSchema,
  kind: AgentJobKindSchema,
  /** What the job is about: session title, prompt text, automation name or pull request. */
  title: z.string(),
  /** Current tool, last activity, question or reason; null when there is nothing to add. */
  detail: z.string().nullable(),
  /** Session the job runs in or opens; null for an automation run not started yet. */
  sessionId: IdSchema.nullable(),
  /** Role of that session (an orchestrator conversation or a worker). */
  sessionRole: SessionRoleSchema.nullable(),
  projectId: IdSchema.nullable(),
  projectName: z.string().nullable(),
  /** Agent driver; null when not known yet (an automation run not started). */
  driver: AgentDriverIdSchema.nullable(),
  /** Person who started it: the prompt's author, the session owner or the automation's author. */
  personId: IdSchema.nullable(),
  personName: z.string().nullable(),
  /** When the job entered its state: turn start, wait start, queue time, run or due time. */
  since: TimestampSchema,
  /**
   * Pull request of a merge request or review, opened at
   * `/sessions/:sessionId/pull/:number`; null otherwise or from older servers.
   */
  pullRequestNumber: z.number().int().positive().nullable().default(null),
  /** Prompt command id of a queued prompt. */
  commandId: IdSchema.nullable(),
  /** Automation of an automation row. */
  automationId: IdSchema.nullable(),
  actions: AgentJobActionsSchema,
});

/** A row of the jobs page, see {@link AgentJobSchema}. */
export type AgentJob = z.infer<typeof AgentJobSchema>;

/** Running and waiting counts, the sidebar badge being their sum. */
export const AgentJobsSummarySchema = z.object({
  running: z.number().int().nonnegative(),
  waiting: z.number().int().nonnegative(),
});

/** Response of {@link AGENT_JOBS_SUMMARY_ROUTE}. */
export type AgentJobsSummary = z.infer<typeof AgentJobsSummarySchema>;

/** Most rows returned per group; `truncated` names the groups that had more. */
export const AGENT_JOBS_GROUP_LIMIT = 2000;

/**
 * Response of {@link AGENT_JOBS_ROUTE}: the caller's readable jobs in the
 * current organization, newest first within each group.
 */
export const AgentJobsSchema = z.object({
  jobs: z.array(AgentJobSchema),
  /** Groups cut at {@link AGENT_JOBS_GROUP_LIMIT} rows. */
  truncated: z.array(AgentJobGroupSchema),
  generatedAt: TimestampSchema,
});

/** Response of {@link AGENT_JOBS_ROUTE}. */
export type AgentJobs = z.infer<typeof AgentJobsSchema>;
