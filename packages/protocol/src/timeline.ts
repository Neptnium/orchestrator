import { z } from 'zod';
import type { SessionEvent } from './events.js';
import { WorkspaceEntryPathSchema } from './workspace.js';

/*
 * Parts of the rich timeline: the agent's plan, the details of tool calls
 * (command, paths, line counts), background tasks and the files a turn
 * changed. The event payloads that use them are in `events.ts`.
 */

/** Statuses of a plan step, as ACP and Codex report them. */
export const PLAN_ENTRY_STATUSES = ['pending', 'in_progress', 'completed'] as const;

/** Schema of a plan step status. */
export const PlanEntryStatusSchema = z.enum(PLAN_ENTRY_STATUSES);

/** Status of a plan step, see {@link PLAN_ENTRY_STATUSES}. */
export type PlanEntryStatus = z.infer<typeof PlanEntryStatusSchema>;

/** Priorities of a plan step (ACP); Codex reports none. */
export const PLAN_ENTRY_PRIORITIES = ['high', 'medium', 'low'] as const;

/** Most steps one plan may carry; the runner keeps the first ones. */
export const MAX_PLAN_ENTRIES = 500;

/**
 * Plan id of a driver that reports a single plan without an id (Claude
 * Code's checklist without plan operations, Codex's turn plan).
 */
export const DEFAULT_PLAN_ID = 'plan';

/** Schema of one plan step. */
export const PlanEntrySchema = z.object({
  /** What the step does ("Build the container image"). */
  content: z.string(),
  status: PlanEntryStatusSchema,
  /** Priority, or null when the driver reports none. */
  priority: z.enum(PLAN_ENTRY_PRIORITIES).nullable(),
});

/** One plan step. */
export type PlanEntry = z.infer<typeof PlanEntrySchema>;

/**
 * Counts the done steps of a plan, for the plan card's "2/5".
 *
 * @param entries - The plan's steps.
 * @returns Steps `completed`, and steps in total.
 */
export function planProgress(entries: readonly Pick<PlanEntry, 'status'>[]): {
  done: number;
  total: number;
} {
  return {
    done: entries.filter((entry) => entry.status === 'completed').length,
    total: entries.length,
  };
}

/** Most paths one tool call or tool result may list. */
export const MAX_TOOL_PATHS = 100;

/** Longest path a tool call may report, in UTF-16 code units. */
export const MAX_TOOL_PATH_LENGTH = 4096;

/**
 * Schema of a file a tool call touches, as the agent reported it.
 *
 * @remarks
 * `path` is the agent's path: absolute in the sandbox (`/tmp/x/r5.md`,
 * `/data/workspace/repo/src/a.ts`) or relative to the workdir. It may lie
 * outside the workspace; {@link toWorkspacePath} tells whether the files
 * panel can open it.
 */
export const ToolPathSchema = z.object({
  path: z.string().min(1).max(MAX_TOOL_PATH_LENGTH),
  /** 1-based line the tool reads or changes, when reported. */
  line: z.int().min(1).nullable(),
});

/** A file a tool call touches. */
export type ToolPath = z.infer<typeof ToolPathSchema>;

/**
 * Schema of the lines a tool wrote in one file, for "Wrote r5.md +11".
 *
 * @remarks
 * Counted by the runner from the diff the agent reports (ACP diff content,
 * Codex file changes). A count is null when unknown (binary file, no diff).
 */
export const ToolFileLinesSchema = z.object({
  /** The agent's path, as in {@link ToolPathSchema}. */
  path: z.string().min(1).max(MAX_TOOL_PATH_LENGTH),
  added: z.int().min(0).nullable(),
  removed: z.int().min(0).nullable(),
});

/** Lines a tool wrote in one file. */
export type ToolFileLines = z.infer<typeof ToolFileLinesSchema>;

/**
 * Kinds of background task.
 *
 * @remarks
 * `shell`: a command left running (Claude Code's background Bash, a Codex
 * background terminal). `agent`: a sub-agent working in the background.
 * `monitor`: a watcher that reports events. `workflow`: a scripted series of
 * steps. `other`: anything else the driver reports.
 */
export const TASK_KINDS = ['shell', 'agent', 'monitor', 'workflow', 'other'] as const;

/** Schema of a background task kind. */
export const TaskKindSchema = z.enum(TASK_KINDS);

/** Kind of a background task, see {@link TASK_KINDS}. */
export type TaskKind = z.infer<typeof TaskKindSchema>;

/**
 * How a background task ended.
 *
 * @remarks
 * `completed` and `failed`: it finished by itself. `stopped`: stopped by the
 * user (`session.stop_task`) or by the agent. `lost`: the runner can no
 * longer follow it (the driver closed or the runner restarted while it ran).
 */
export const TASK_END_STATUSES = ['completed', 'failed', 'stopped', 'lost'] as const;

/** Schema of a task end status. */
export const TaskEndStatusSchema = z.enum(TASK_END_STATUSES);

/** How a background task ended, see {@link TASK_END_STATUSES}. */
export type TaskEndStatus = z.infer<typeof TaskEndStatusSchema>;

/** A background task that runs now, from {@link runningTasks}. */
export interface RunningTaskView {
  /** Task id. */
  taskId: string;
  kind: TaskKind;
  /** Latest title. */
  title: string;
  /** Command, for a shell task. */
  command: string | null;
  /** Latest progress line, or null. */
  summary: string | null;
  /** Whether the user can stop it (`session.stop_task`). */
  canStop: boolean;
  /** Tool call that started it, or null. */
  toolCallId: string | null;
  /** Seq of its `task.started` event. */
  seq: number;
  /** When it started (`ts` of `task.started`); the strip's duration counts from it. */
  startedAt: string;
}

/**
 * Lists the background tasks still running, oldest first, for the strip
 * above the composer.
 *
 * @remarks
 * A task runs from its `task.started` to its `task.ended`. `task.updated`
 * changes its title or summary. `session.detached` and the terminal events
 * end every task: the sandbox no longer runs them. A `task.started` for an
 * id already running replaces it.
 *
 * @param events - The session's events, in seq order.
 * @returns The running tasks, in start order.
 */
export function runningTasks(events: readonly SessionEvent[]): RunningTaskView[] {
  const tasks = new Map<string, RunningTaskView>();
  for (const event of events) {
    switch (event.type) {
      case 'task.started': {
        const { taskId, kind, title, command, canStop, toolCallId } = event.payload;
        tasks.delete(taskId);
        tasks.set(taskId, {
          taskId,
          kind,
          title,
          command,
          summary: null,
          canStop,
          toolCallId,
          seq: event.seq,
          startedAt: event.ts,
        });
        break;
      }
      case 'task.updated': {
        const task = tasks.get(event.payload.taskId);
        if (task === undefined) break;
        const { title, summary } = event.payload;
        if (title !== undefined) task.title = title;
        if (summary !== undefined) task.summary = summary;
        break;
      }
      case 'task.ended':
        tasks.delete(event.payload.taskId);
        break;
      case 'session.recovering':
      case 'session.detached':
      case 'session.stopped':
      case 'session.crashed':
      case 'session.failed':
        tasks.clear();
        break;
      default:
        break;
    }
  }
  return [...tasks.values()];
}

/**
 * How a file changed during a turn: `added` (did not exist), `modified`,
 * `deleted`, or `renamed` (moved, possibly also modified; see
 * `previousPath`).
 */
export const FILE_CHANGE_KINDS = ['added', 'modified', 'deleted', 'renamed'] as const;

/** Schema of a file change kind. */
export const FileChangeKindSchema = z.enum(FILE_CHANGE_KINDS);

/** How a file changed, see {@link FILE_CHANGE_KINDS}. */
export type FileChangeKind = z.infer<typeof FileChangeKindSchema>;

/** Most files one `files.changed` event lists; `totalFiles` counts the others. */
export const MAX_CHANGED_FILES = 500;

/** Schema of one file a turn changed. */
export const ChangedFileSchema = z.object({
  /** Workspace path after the turn (before it, for a deletion). */
  path: WorkspaceEntryPathSchema,
  change: FileChangeKindSchema,
  /** Path before a rename; null otherwise. */
  previousPath: WorkspaceEntryPathSchema.nullable(),
  /** Lines added; null for a binary file. */
  added: z.int().min(0).nullable(),
  /** Lines removed; null for a binary file. */
  removed: z.int().min(0).nullable(),
});

/** One file a turn changed. */
export type ChangedFile = z.infer<typeof ChangedFileSchema>;

/**
 * Checks that the `files.changed` totals are consistent with its file list.
 *
 * @param payload - Parsed payload.
 * @returns True when `totalFiles` is at least the number of listed files and
 *   the line totals at least the sums of the listed counts.
 */
export function consistentFilesChanged(payload: {
  files: readonly Pick<ChangedFile, 'added' | 'removed'>[];
  totalFiles: number;
  linesAdded: number;
  linesRemoved: number;
}): boolean {
  const sum = (key: 'added' | 'removed'): number =>
    payload.files.reduce((total, file) => total + (file[key] ?? 0), 0);
  return (
    payload.totalFiles >= payload.files.length &&
    payload.linesAdded >= sum('added') &&
    payload.linesRemoved >= sum('removed')
  );
}
