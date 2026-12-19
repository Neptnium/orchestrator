import { z } from 'zod';
import { hasDefinedField, IdSchema, TimestampSchema } from './common.js';
import { IssueTrackerProviderSchema } from './issue-trackers.js';
import { SessionAgentChoiceSchema } from './project-settings.js';

/*
 * Task Sync: issues of a project's tracker that carry a label become worker
 * sessions, and the issue follows the work (a comment when it starts, the
 * pull request's status, closed when it merges). docs/task-sync.md.
 */

/** Longest rule name. */
export const MAX_TASK_SYNC_RULE_NAME_LENGTH = 80;

/** Longest instructions a rule puts above the issue in the first prompt. */
export const MAX_TASK_SYNC_INSTRUCTIONS_LENGTH = 4000;

/**
 * Longest issue text (title and description) quoted into the first prompt;
 * longer text is cut with an ellipsis.
 */
export const MAX_TASK_SYNC_ISSUE_TEXT_LENGTH = 8000;

/** Longest tracker status name a rule moves a merged issue to. */
export const MAX_TASK_SYNC_STATUS_LENGTH = 100;

/** Longest error message kept on a rule or a synced issue. */
export const MAX_TASK_SYNC_ERROR_LENGTH = 500;

/** Fewest minutes between two polls of a rule. */
export const MIN_TASK_SYNC_POLL_MINUTES = 5;

/** Most minutes between two polls of a rule. */
export const MAX_TASK_SYNC_POLL_MINUTES = 1440;

/** Minutes between two polls when the rule does not say. */
export const DEFAULT_TASK_SYNC_POLL_MINUTES = 15;

/** Most rules one project keeps. */
export const MAX_TASK_SYNC_RULES_PER_PROJECT = 20;

/** Most synced issues the Task Sync page lists, newest first. */
export const MAX_TASK_SYNC_ITEMS_LISTED = 50;

/**
 * Label a rule follows.
 *
 * @remarks
 * Letters, digits, spaces and `_ . : / -` only: the label goes into each
 * tracker's own query (GitHub's comma-separated `labels`, Jira's quoted JQL,
 * Linear's filter), and this set needs no escaping in any of them.
 */
export const TaskSyncLabelSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[\p{L}\p{N} _.:/-]+$/u, 'Use letters, digits, spaces and _ . : / - only');

/** Assignee a rule also requires (login or display name, case-insensitive), or null. */
export const TaskSyncAssigneeSchema = z.string().trim().min(1).max(100).nullable();

/** What a rule writes back on the issue. Each is optional. */
export const TaskSyncWriteBackSchema = z.strictObject({
  /** Comment with the session link when the session starts. */
  commentOnStart: z.boolean().default(true),
  /** Keep a comment with the pull request's link and status. */
  commentOnPullRequest: z.boolean().default(true),
  /** Close the issue (or move it to `doneStatus`) when the pull request merges. */
  closeOnMerge: z.boolean().default(false),
  /**
   * Jira or Linear status to move a merged issue to; null picks the tracker's
   * first "done" status. GitHub closes the issue and ignores it.
   */
  doneStatus: z.string().trim().min(1).max(MAX_TASK_SYNC_STATUS_LENGTH).nullable().default(null),
});

/** What a rule writes back, see {@link TaskSyncWriteBackSchema}. */
export type TaskSyncWriteBack = z.infer<typeof TaskSyncWriteBackSchema>;

/**
 * Why a rule or a synced issue needs attention.
 *
 * - `tracker_missing`: the project has no issue tracker linked;
 * - `tracker_unreachable`: the tracker did not answer or failed;
 * - `permission_denied`: the tracker refused to list or read issues;
 * - `session_not_created`: the session could not start (quota, budget,
 *   policy, the rule's author lost access);
 * - `write_back_denied`: the tracker refused a comment or a status change,
 *   so the issue is followed read-only;
 * - `write_back_failed`: a comment or status change failed and is retried.
 */
export const TASK_SYNC_ERROR_CODES = [
  'tracker_missing',
  'tracker_unreachable',
  'permission_denied',
  'session_not_created',
  'write_back_denied',
  'write_back_failed',
] as const;

/** Schema of an error code, see {@link TASK_SYNC_ERROR_CODES}. */
export const TaskSyncErrorCodeSchema = z.enum(TASK_SYNC_ERROR_CODES);

/** An error code, see {@link TASK_SYNC_ERROR_CODES}. */
export type TaskSyncErrorCode = z.infer<typeof TaskSyncErrorCodeSchema>;

/** The last error of a rule or a synced issue. */
export const TaskSyncErrorSchema = z.object({
  code: TaskSyncErrorCodeSchema,
  message: z.string().max(MAX_TASK_SYNC_ERROR_LENGTH),
  at: TimestampSchema,
});

/** An error, see {@link TaskSyncErrorSchema}. */
export type TaskSyncError = z.infer<typeof TaskSyncErrorSchema>;

/** A project's rule: which issues become sessions, and what follows on the issue. */
export const TaskSyncRuleSchema = z.object({
  id: IdSchema,
  projectId: IdSchema,
  name: z.string().min(1).max(MAX_TASK_SYNC_RULE_NAME_LENGTH),
  enabled: z.boolean(),
  label: TaskSyncLabelSchema,
  assignee: TaskSyncAssigneeSchema,
  /** Agent, model and effort of the sessions the rule starts. */
  agent: SessionAgentChoiceSchema,
  /** Placed above the quoted issue in the first prompt; may use `{{issue.key}}`, `{{issue.title}}`, `{{issue.url}}`. */
  instructions: z.string().max(MAX_TASK_SYNC_INSTRUCTIONS_LENGTH),
  writeBack: TaskSyncWriteBackSchema,
  pollMinutes: z.int().min(MIN_TASK_SYNC_POLL_MINUTES).max(MAX_TASK_SYNC_POLL_MINUTES),
  /** Account the sessions run as; null once it was deleted (the rule then pauses). */
  createdBy: IdSchema.nullable(),
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
  lastPolledAt: TimestampSchema.nullable(),
  lastError: TaskSyncErrorSchema.nullable(),
});

/** A rule, see {@link TaskSyncRuleSchema}. */
export type TaskSyncRule = z.infer<typeof TaskSyncRuleSchema>;

/** Request to create a rule. */
export const CreateTaskSyncRuleSchema = z.strictObject({
  name: z.string().trim().min(1).max(MAX_TASK_SYNC_RULE_NAME_LENGTH),
  enabled: z.boolean().default(true),
  label: TaskSyncLabelSchema,
  assignee: TaskSyncAssigneeSchema.default(null),
  agent: SessionAgentChoiceSchema.default({}),
  instructions: z.string().trim().max(MAX_TASK_SYNC_INSTRUCTIONS_LENGTH).default(''),
  writeBack: TaskSyncWriteBackSchema.default({
    commentOnStart: true,
    commentOnPullRequest: true,
    closeOnMerge: false,
    doneStatus: null,
  }),
  pollMinutes: z
    .int()
    .min(MIN_TASK_SYNC_POLL_MINUTES)
    .max(MAX_TASK_SYNC_POLL_MINUTES)
    .default(DEFAULT_TASK_SYNC_POLL_MINUTES),
});

/** A create request as a client may write it, defaults omitted. */
export type CreateTaskSyncRuleInput = z.input<typeof CreateTaskSyncRuleSchema>;

/** Request to change a rule; omitted fields keep their value. */
export const UpdateTaskSyncRuleSchema = z
  .strictObject({
    name: z.string().trim().min(1).max(MAX_TASK_SYNC_RULE_NAME_LENGTH).optional(),
    enabled: z.boolean().optional(),
    label: TaskSyncLabelSchema.optional(),
    assignee: TaskSyncAssigneeSchema.optional(),
    agent: SessionAgentChoiceSchema.optional(),
    instructions: z.string().trim().max(MAX_TASK_SYNC_INSTRUCTIONS_LENGTH).optional(),
    writeBack: TaskSyncWriteBackSchema.optional(),
    pollMinutes: z.int().min(MIN_TASK_SYNC_POLL_MINUTES).max(MAX_TASK_SYNC_POLL_MINUTES).optional(),
  })
  .refine(hasDefinedField, 'Provide at least one change');

/** An update request as a client may write it. */
export type UpdateTaskSyncRuleInput = z.input<typeof UpdateTaskSyncRuleSchema>;

/**
 * Where a synced issue stands.
 *
 * - `queued`: matched, its session is about to start;
 * - `started`: its session runs;
 * - `pull_request`: the session opened a pull request;
 * - `merged`: the pull request merged;
 * - `closed`: merged, and the issue was closed or moved to the done status;
 * - `failed`: the session could not start (retry from the page).
 */
export const TASK_SYNC_ITEM_STATUSES = [
  'queued',
  'started',
  'pull_request',
  'merged',
  'closed',
  'failed',
] as const;

/** Schema of a synced issue's status, see {@link TASK_SYNC_ITEM_STATUSES}. */
export const TaskSyncItemStatusSchema = z.enum(TASK_SYNC_ITEM_STATUSES);

/** A synced issue's status. */
export type TaskSyncItemStatus = z.infer<typeof TaskSyncItemStatusSchema>;

/** One issue a rule matched: one per rule and issue, never two. */
export const TaskSyncItemSchema = z.object({
  id: IdSchema,
  ruleId: IdSchema,
  /** The tracker's issue; its title is untrusted text. */
  issue: z.object({
    id: z.string().min(1).max(200),
    key: z.string().min(1).max(200),
    title: z.string().max(500),
    url: z.string().max(2000),
  }),
  status: TaskSyncItemStatusSchema,
  sessionId: IdSchema.nullable(),
  pullRequestUrl: z.string().max(2000).nullable(),
  /** True once the tracker refused a comment or status change: the issue is followed read-only. */
  readOnly: z.boolean(),
  error: TaskSyncErrorSchema.nullable(),
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
});

/** A synced issue, see {@link TaskSyncItemSchema}. */
export type TaskSyncItem = z.infer<typeof TaskSyncItemSchema>;

/** A project's Task Sync page: its tracker, its rules and the latest synced issues. */
export const TaskSyncOverviewSchema = z.object({
  /** The project's linked tracker, or null when none is linked. */
  tracker: IssueTrackerProviderSchema.nullable(),
  /** Whether the caller may create, edit, poll and retry. */
  canManage: z.boolean(),
  rules: z.array(TaskSyncRuleSchema).max(MAX_TASK_SYNC_RULES_PER_PROJECT),
  /** Newest first, at most {@link MAX_TASK_SYNC_ITEMS_LISTED}. */
  items: z.array(TaskSyncItemSchema).max(MAX_TASK_SYNC_ITEMS_LISTED),
});

/** The Task Sync page's data, see {@link TaskSyncOverviewSchema}. */
export type TaskSyncOverview = z.infer<typeof TaskSyncOverviewSchema>;

/**
 * Path of a project's Task Sync overview (`GET`).
 *
 * @param projectId - Project id.
 * @returns The path, for example `/api/projects/<id>/task-sync`.
 * @throws ZodError when the id is not a UUID.
 */
export function taskSyncPath(projectId: string): string {
  return `/api/projects/${IdSchema.parse(projectId)}/task-sync`;
}

/**
 * Path of a project's rules (`POST`), or of one rule (`PATCH`, `DELETE`).
 *
 * @param projectId - Project id.
 * @param ruleId - Rule id, for one rule.
 * @returns The path, for example `/api/projects/<id>/task-sync/rules/<ruleId>`.
 * @throws ZodError when an id is not a UUID.
 */
export function taskSyncRulesPath(projectId: string, ruleId?: string): string {
  const rules = `${taskSyncPath(projectId)}/rules`;
  return ruleId === undefined ? rules : `${rules}/${IdSchema.parse(ruleId)}`;
}

/**
 * Path that polls one rule now (`POST`).
 *
 * @param projectId - Project id.
 * @param ruleId - Rule id.
 * @returns The path, for example `/api/projects/<id>/task-sync/rules/<ruleId>/sync`.
 * @throws ZodError when an id is not a UUID.
 */
export function taskSyncRuleSyncPath(projectId: string, ruleId: string): string {
  return `${taskSyncRulesPath(projectId, ruleId)}/sync`;
}

/**
 * Path that retries a failed synced issue (`POST`): its session, or its
 * write-back.
 *
 * @param projectId - Project id.
 * @param itemId - Synced issue id.
 * @returns The path, for example `/api/projects/<id>/task-sync/items/<itemId>/retry`.
 * @throws ZodError when an id is not a UUID.
 */
export function taskSyncItemRetryPath(projectId: string, itemId: string): string {
  return `${taskSyncPath(projectId)}/items/${IdSchema.parse(itemId)}/retry`;
}
