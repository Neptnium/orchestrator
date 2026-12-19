import { z } from 'zod';
import { ApprovalModeSchema } from './agent.js';
import { IdSchema } from './common.js';
import { SandboxProfileSchema } from './sandbox-profile.js';
import { SandboxStatusSchema } from './status.js';

/** Title shown for another account's private conversation (an orchestrator session). */
export const PRIVATE_SESSION_TITLE = 'Private session';

/** Settings page of the admin sandboxes screen. */
export const ADMIN_SANDBOXES_SETTINGS_PAGE_PATH = '/settings/sandboxes';

/** `GET`: the sandboxes an administrator governs ({@link AdminSandboxList}). */
export const ADMIN_SANDBOXES_PATH = '/api/admin/sandboxes';

/**
 * Actions an administrator can apply to a sandbox from the admin screen.
 * `reset` replaces its container and workspace with a fresh sandbox from its
 * image for the same sessions: uncommitted and unpushed work in it is lost.
 */
export const ADMIN_SANDBOX_ACTIONS = ['sleep', 'wake', 'stop', 'reset'] as const;

/** Schema of an {@link ADMIN_SANDBOX_ACTIONS} entry. */
export const AdminSandboxActionSchema = z.enum(ADMIN_SANDBOX_ACTIONS);

/** An admin sandbox action: suspend, wake, stop or reset to a clean image. */
export type AdminSandboxAction = z.infer<typeof AdminSandboxActionSchema>;

/**
 * Path of an admin action on one sandbox of an organization.
 *
 * @param organizationId - Organization that owns the sandbox.
 * @param sandboxId - The sandbox.
 * @param action - What to do.
 * @returns `POST` path, answered with the updated {@link AdminSandboxRow}.
 */
export function adminSandboxActionPath(
  organizationId: string,
  sandboxId: string,
  action: AdminSandboxAction,
): string {
  return `/api/organizations/${encodeURIComponent(organizationId)}/sandboxes/${encodeURIComponent(sandboxId)}/${action}`;
}

/**
 * State filters of the list: `running` (starting or running), `paused`
 * (suspending, suspended, waking or a failed wake) and `all` (both).
 * Ended sandboxes are never listed.
 */
export const ADMIN_SANDBOX_STATE_FILTERS = ['running', 'paused', 'all'] as const;

/** Schema of an {@link ADMIN_SANDBOX_STATE_FILTERS} entry. */
export const AdminSandboxStateFilterSchema = z.enum(ADMIN_SANDBOX_STATE_FILTERS);

/** A state filter of the admin sandboxes list. */
export type AdminSandboxStateFilter = z.infer<typeof AdminSandboxStateFilterSchema>;

/** Query of {@link ADMIN_SANDBOXES_PATH}. */
export const AdminSandboxListQuerySchema = z.strictObject({
  /** One organization; omitted: the current one (every one for the instance admin). */
  organizationId: IdSchema.optional(),
  state: AdminSandboxStateFilterSchema.default('running'),
  /** A {@link SandboxLocation} id; omitted: every location. */
  location: z.string().min(1).max(300).optional(),
  /**
   * Sandbox ids, comma separated (at most {@link MAX_CHANGES_FOR}), whose
   * `AdminSandboxRow.unpushedChanges` to compute: the reset
   * confirmation asks for its rows. Others report null.
   */
  changesFor: z
    .string()
    .max(4000)
    .transform((text) => text.split(',').filter((id) => id !== ''))
    .pipe(z.array(IdSchema).max(100))
    .optional(),
});

/** Most sandboxes one list computes `AdminSandboxRow.unpushedChanges` for. */
export const MAX_CHANGES_FOR = 100;

/** Parsed query of the admin sandboxes list. */
export type AdminSandboxListQuery = z.infer<typeof AdminSandboxListQuerySchema>;

/** Where sandboxes run: the provider and the engine or cluster that hosts them. */
export const SandboxLocationSchema = z.strictObject({
  /** Stable filter value: `<provider>:<host>`. */
  id: z.string().min(1).max(300),
  /** Provider name, as stored on the sandbox (`docker`, `kubernetes`). */
  provider: z.string().min(1).max(100),
  /** Docker engine or Kubernetes namespace, without credentials. */
  host: z.string().min(1).max(200),
  /** Short label for the badge, for example `Docker · local`. */
  label: z.string().min(1).max(250),
});

/** A sandbox location, see {@link SandboxLocationSchema}. */
export type SandboxLocation = z.infer<typeof SandboxLocationSchema>;

/**
 * The latest CPU and memory sample a sandbox's runner reported from its
 * cgroup (`resources.usage`, docs/protocol.md, "Sandbox resource usage").
 */
export const SandboxUsageSampleSchema = z.strictObject({
  /** Average CPU cores used over the sampling interval. */
  cpuCores: z.number().min(0),
  /** Memory charged to the sandbox's cgroup, in bytes. */
  memoryBytes: z.number().int().min(0),
  /** Memory limit the cgroup enforces, or null when unlimited. */
  memoryLimitBytes: z.number().int().positive().nullable(),
  /** CPU quota the cgroup enforces, in cores, or null when unlimited. */
  cpuLimitCores: z.number().positive().nullable(),
  /** When the server stored the sample. */
  sampledAt: z.iso.datetime({ offset: true }),
});

/** A sandbox's latest usage sample. */
export type SandboxUsageSample = z.infer<typeof SandboxUsageSampleSchema>;

/** One sandbox on the admin screen. */
export const AdminSandboxRowSchema = z.strictObject({
  sandboxId: IdSchema,
  status: SandboxStatusSchema,
  organization: z.strictObject({ id: IdSchema, name: z.string() }).nullable(),
  project: z.strictObject({ id: IdSchema, name: z.string() }).nullable(),
  /** The sandbox's oldest live session (a shared sandbox has several). */
  session: z
    .strictObject({
      id: IdSchema,
      title: z.string(),
      branch: z.string().nullable(),
      driver: z.string(),
      approvalMode: ApprovalModeSchema,
      owner: z.strictObject({ id: IdSchema, name: z.string() }),
    })
    .nullable(),
  /** Live sessions on the sandbox. */
  sessionCount: z.int().min(0),
  /** Repository (`owner/name`), or null for a session without one. */
  repository: z.string().nullable(),
  location: SandboxLocationSchema,
  /** CPU and memory the sandbox was granted, or null before provisioning. */
  granted: z
    .strictObject({ cpus: z.number().positive(), memoryBytes: z.int().positive() })
    .nullable(),
  /** Latest runner sample, or null when the runner has not reported any. */
  usage: SandboxUsageSampleSchema.nullable(),
  egress: z.strictObject({
    mode: z.enum(['open', 'restricted']),
    /** Hosts allowed beyond the server, null in `open` mode. */
    allowlistSize: z.int().min(0).nullable(),
  }),
  isolation: z.strictObject({
    /** `container` (Docker) or `pod` (Kubernetes). */
    unit: z.enum(['container', 'pod']),
    profile: SandboxProfileSchema,
  }),
  /** Docker engine reachable from the sandbox: none (sandboxes never get one). */
  dockerAccess: z.enum(['none']),
  /** Number of environment variables served to the sandbox; never names or values. */
  injectedSecrets: z.int().min(0),
  /**
   * Whether one of its sessions reported changed files (`files.changed`)
   * after its last push (`branch.pushed`): work a reset would lose. Edits no
   * turn reported are not known. Present only for the rows the list was
   * asked about (`changesFor`), so ordinary lists keep the shape older
   * pages and servers know.
   */
  unpushedChanges: z.boolean().optional(),
  /**
   * Every live session of the sandbox, oldest first: those a reset sends
   * back to a fresh clone. Present only for `changesFor` rows. A private
   * conversation of another account (an orchestrator session) has the
   * title {@link PRIVATE_SESSION_TITLE}.
   */
  sessions: z
    .array(z.strictObject({ id: IdSchema, title: z.string(), owner: z.string() }))
    .max(200)
    .optional(),
  /** When the current compute unit started, or null when it has not. */
  startedAt: z.iso.datetime({ offset: true }).nullable(),
});

/** A sandbox on the admin screen. */
export type AdminSandboxRow = z.infer<typeof AdminSandboxRowSchema>;

/** Response of {@link ADMIN_SANDBOXES_PATH}. */
export const AdminSandboxListSchema = z.strictObject({
  /** The installation's provider and whether it answered. */
  provider: z.strictObject({
    name: z.string(),
    /** Short description for the page subtitle. */
    description: z.string(),
    reachable: z.boolean(),
  }),
  /** Every location with a listed sandbox (before the location filter) and its running count. */
  locations: z.array(SandboxLocationSchema.extend({ running: z.int().min(0) })).max(100),
  /** Counts per state filter, before the state filter and after the location filter. */
  counts: z.strictObject({ running: z.int().min(0), paused: z.int().min(0), all: z.int().min(0) }),
  /** Whether rows of several organizations are listed (the instance admin without a filter). */
  allOrganizations: z.boolean(),
  rows: z.array(AdminSandboxRowSchema).max(1000),
});

/** The admin sandboxes list. */
export type AdminSandboxList = z.infer<typeof AdminSandboxListSchema>;

/**
 * Interval between two `resources.usage` messages of a runner, in
 * milliseconds. The admin screen refreshes faster, so a sample is at most
 * this old plus one refresh.
 */
export const RUNNER_RESOURCE_USAGE_INTERVAL_MS = 10_000;

/**
 * Runner message `resources.usage`: the sandbox's own cgroup v2 usage,
 * sent every {@link RUNNER_RESOURCE_USAGE_INTERVAL_MS} on a connection whose
 * `welcome` carried `resourceUsage: true`. The server keeps the latest one.
 */
export const RunnerResourceUsageMessageSchema = z.object({
  type: z.literal('resources.usage'),
  /** Average CPU cores used since the previous sample (or since the cgroup started). */
  cpuCores: z.number().min(0).max(10_000),
  /** `memory.current`, in bytes. */
  memoryBytes: z.int().min(0).max(Number.MAX_SAFE_INTEGER),
  /** `memory.max` in bytes, or null for `max`. */
  memoryLimitBytes: z.int().positive().max(Number.MAX_SAFE_INTEGER).nullable(),
  /** `cpu.max` quota divided by its period, or null for `max`. */
  cpuLimitCores: z.number().positive().max(10_000).nullable(),
});

/** A `resources.usage` runner message. */
export type RunnerResourceUsageMessage = z.infer<typeof RunnerResourceUsageMessageSchema>;
