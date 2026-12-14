import { z } from 'zod';
import { hasDefinedField, IdSchema, RepoUrlSchema, TimestampSchema } from './common.js';
import { ProjectSettingsPatchSchema, ProjectSettingsSchema } from './project-settings.js';
import { ProjectSourceControlSchema } from './source-control.js';
import { ProjectVisibilitySchema } from './project-access.js';

/*
 * Projects: repositories and their settings. Sessions belong to a project, or
 * to none (project-less chats).
 */

/** Maximum length of a project name, in characters. */
export const MAX_PROJECT_NAME_LENGTH = 100;

/** Schema of a project name. */
export const ProjectNameSchema = z.string().trim().min(1).max(MAX_PROJECT_NAME_LENGTH);

/**
 * Schema of a git branch name.
 *
 * @remarks
 * A conservative subset of `git check-ref-format --branch`: ASCII letters,
 * digits, `.`, `_`, `-` and `/`; no empty, `.`-led or `.lock` component; no
 * `..`, no leading `-`, no trailing `/` or `.`.
 */
export const GitBranchNameSchema = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[A-Za-z0-9._/-]+$/, 'Branch names use letters, digits, ".", "_", "-" and "/"')
  .refine(
    (value) =>
      !value.startsWith('-') &&
      !value.endsWith('.') &&
      !value.includes('..') &&
      value
        .split('/')
        .every((part) => part !== '' && !part.startsWith('.') && !part.endsWith('.lock')),
    'Invalid branch name',
  );

/** A workspace folder is one safe path segment. */
export const WorkspaceFolderNameSchema = z
  .string()
  .trim()
  .max(80)
  .regex(/^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9_-])?$/, 'Enter a single folder name');

/**
 * Derives a workspace folder from the last component of a repository name.
 * @param fullName - Repository name, optionally with its namespace.
 * @returns A folder name that passes {@link WorkspaceFolderNameSchema}.
 */
export function defaultWorkspaceFolder(fullName: string): string {
  const name = fullName.split('/').at(-1) ?? '';
  return (
    name
      .replace(/[^A-Za-z0-9._-]+/g, '-')
      .replace(/^[^A-Za-z0-9]+/, '')
      .slice(0, 80)
      .replace(/\.+$/, '') || 'repository'
  );
}

/** A repository attached to a project, also stored in new session snapshots. */
export const ProjectRepositorySchema = z.object({
  id: IdSchema,
  /** Null for a URL without an explicitly selected source control connection. */
  connectionId: IdSchema.nullable(),
  repoUrl: z.string(),
  fullName: z.string(),
  defaultBranch: z.string(),
  defaultBranchAuto: z.boolean(),
  folderName: WorkspaceFolderNameSchema,
  primary: z.boolean(),
});

/** A project's repository and workspace configuration. */
export type ProjectRepository = z.infer<typeof ProjectRepositorySchema>;

/** Repository list, with the primary first. */
export const ProjectRepositoryListSchema = z.array(ProjectRepositorySchema);

/** Adds a repository. Omit the branch to use the remote default. */
export const AddProjectRepositorySchema = z.object({
  repoUrl: RepoUrlSchema,
  connectionId: IdSchema.nullable().optional(),
  defaultBranch: GitBranchNameSchema.optional(),
  folderName: WorkspaceFolderNameSchema.optional(),
});

/** Body of `POST /api/projects/:id/repositories`. */
export type AddProjectRepository = z.input<typeof AddProjectRepositorySchema>;

/** Changes the checkout or promotes a repository to primary. A null branch restores auto. */
export const UpdateProjectRepositorySchema = z
  .strictObject({
    defaultBranch: GitBranchNameSchema.nullable().optional(),
    folderName: WorkspaceFolderNameSchema.optional(),
    primary: z.literal(true).optional(),
  })
  .refine(hasDefinedField, 'Nothing to update');

/** Body of `PATCH /api/projects/:id/repositories/:repositoryId`. */
export type UpdateProjectRepository = z.input<typeof UpdateProjectRepositorySchema>;

/** Connections and known granted repository names available to a project creator. */
export const ProjectRepositoryOptionListSchema = z.array(
  z.object({
    connectionId: IdSchema,
    displayName: z.string(),
    repositoryOrigin: z.url(),
    repositories: z.array(z.string()),
  }),
);

/** One connection in the project repository picker. */
export type ProjectRepositoryOption = z.infer<typeof ProjectRepositoryOptionListSchema>[number];

/** Project route for repository choices scoped to the current or requested organization. */
export const PROJECT_REPOSITORY_OPTIONS_PATH = '/api/projects/repository-options';

/**
 * Schema of the prefix of worker branches (`<prefix>/<name>/root`).
 *
 * @remarks
 * One lowercase path component, so every worker branch of a project lives
 * under one namespace that cleanup rules can target.
 */
export const BranchPrefixSchema = z
  .string()
  .min(1)
  .max(32)
  .regex(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/, 'Lowercase letters, digits and inner "-" only');

/** Branch prefix of a project that does not choose one; matches the `orch.` label prefix. */
export const DEFAULT_BRANCH_PREFIX = 'orch';

/** Schema of a project colour: a lowercase `#rrggbb` hex colour. */
export const ProjectColorSchema = z.string().regex(/^#[0-9a-f]{6}$/, 'Use #rrggbb (lowercase)');

/** Colours a project gets by default ({@link defaultProjectColor}); the first is the design's violet. */
export const PROJECT_COLORS = [
  '#7b61ff',
  '#4f8cff',
  '#22a6a1',
  '#3fae5f',
  '#d4a017',
  '#e5743c',
  '#e05a7a',
  '#9a6be0',
] as const;

/** Schema of a project avatar initial: one or two characters (code points). */
export const ProjectInitialSchema = z
  .string()
  .trim()
  .refine((value) => {
    const length = Array.from(value).length;
    return length >= 1 && length <= 2;
  }, 'One or two characters');

/** Schema of a project as returned by the API. */
export const ProjectSchema = z.object({
  id: IdSchema,
  name: z.string(),
  /** Deprecated compatibility URL of the primary entry in the project repository list. */
  repoUrl: z.string(),
  /** Branch pull requests target and new worker branches start from, for example `main`. */
  defaultBranch: z.string(),
  /**
   * True when `defaultBranch` follows the repository's default branch on
   * the remote ("auto" on the General tab): the server reads the remote's
   * `HEAD` again before it creates a worker branch and updates
   * `defaultBranch` when it changed. False when the user chose a branch.
   */
  defaultBranchAuto: z.boolean().default(false),
  /** Prefix of worker branches: `<branchPrefix>/<name>/root`. */
  branchPrefix: z.string(),
  /** Avatar colour, `#rrggbb`. */
  color: z.string(),
  /** Avatar initial. */
  initial: z.string(),
  /** Owner avatar preference and the same-origin image route when available. */
  repositoryAvatar: z
    .object({ enabled: z.boolean(), url: z.string().startsWith('/api/projects/').nullable() })
    .optional(),
  /** Agents per role, new workers' toggles and scripts, see `ProjectSettingsSchema`. */
  settings: ProjectSettingsSchema.default(() => ProjectSettingsSchema.parse({})),
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
  /** When the project was archived, or null. */
  archivedAt: TimestampSchema.nullable().default(null),
  /**
   * The source control connection that serves the repository
   * (`selectSourceControlConnection`): its provider, VCS, status and
   * capabilities, or null when none does (no credential, no pull request).
   * Optional rather than defaulted, so code that builds a `Project` keeps
   * compiling until it sets the field: absent means the server does not say
   * (it predates source control connections).
   */
  sourceControl: ProjectSourceControlSchema.nullable().optional(),
  /**
   * The organization that owns the project (docs/protocol.md,
   * "Organizations and access"). Optional rather than defaulted, like
   * `sourceControl`: absent means a server from before organizations.
   */
  organizationId: IdSchema.optional(),
  /** Older servers omit visibility; their projects are public within the organization. */
  visibility: ProjectVisibilitySchema.optional(),
});

/** A project as returned by the API. */
export type Project = z.infer<typeof ProjectSchema>;

/**
 * Schema of `GET /api/projects`: the projects of one organization, by name
 * (the query's `organizationId`, else the current organization, see
 * `OrganizationFilterQuerySchema`).
 */
export const ProjectListSchema = z.array(ProjectSchema);

/** Response of `GET /api/projects`. */
export type ProjectList = z.infer<typeof ProjectListSchema>;

/**
 * Schema of `POST /api/projects`.
 *
 * @remarks
 * Without `defaultBranch` the server reads the repository's default branch
 * (its `HEAD`), and uses `main` when it cannot; the project then follows it
 * (`defaultBranchAuto: true`). With one, it keeps that branch. Without
 * `color` and `initial` it uses {@link defaultProjectColor} and
 * {@link projectInitial}. The project starts with the default settings
 * (`DEFAULT_PROJECT_SETTINGS`). It belongs to the organization
 * `organizationId` names, else to the caller's current organization; the
 * caller needs the `project.create` action there (`AUTHORIZATION_MATRIX`).
 */
export const CreateProjectRequestSchema = z
  .object({
    organizationId: IdSchema.optional(),
    visibility: ProjectVisibilitySchema.optional(),
    name: ProjectNameSchema,
    repoUrl: RepoUrlSchema.optional(),
    defaultBranch: GitBranchNameSchema.optional(),
    repositories: z
      .array(AddProjectRepositorySchema.extend({ primary: z.boolean() }))
      .min(1)
      .optional(),
    branchPrefix: BranchPrefixSchema.default(DEFAULT_BRANCH_PREFIX),
    color: ProjectColorSchema.optional(),
    initial: ProjectInitialSchema.optional(),
  })
  .transform((input, ctx) => {
    if (input.repositories === undefined && input.repoUrl !== undefined) {
      return { ...input, repoUrl: input.repoUrl };
    }
    const primary = input.repositories?.filter((repository) => repository.primary) ?? [];
    const [main] = primary;
    if (main === undefined || primary.length !== 1) {
      ctx.addIssue({
        code: 'custom',
        path: [input.repositories === undefined ? 'repoUrl' : 'repositories'],
        message: 'Choose exactly one primary repository',
      });
      return z.NEVER;
    }
    if (
      (input.repoUrl !== undefined && input.repoUrl !== main.repoUrl) ||
      (input.defaultBranch !== undefined && input.defaultBranch !== main.defaultBranch)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['repositories'],
        message: 'Use the primary repository URL and branch',
      });
      return z.NEVER;
    }
    return { ...input, repoUrl: main.repoUrl, defaultBranch: main.defaultBranch };
  });

/** Body of `POST /api/projects`. */
export type CreateProjectRequest = z.input<typeof CreateProjectRequestSchema>;

/**
 * Schema of `PATCH /api/projects/:id`: the fields to change, at least one.
 *
 * @remarks
 * Repository membership and the primary are managed by the repository routes.
 * `archived` sets or clears
 * `archivedAt`. A `defaultBranch` fixes the branch (`defaultBranchAuto`
 * becomes false); `defaultBranchAuto: true` makes the project follow the
 * remote again (the server reads its `HEAD` at once), so the two together
 * are refused. `settings` changes the project settings
 * (`ProjectSettingsPatchSchema`); the server checks the agents it names
 * against the driver catalog (`checkAgentSettings`) and answers 422
 * `AgentSettingsApiError` when one is refused. Running sessions keep what
 * they started with.
 */
export const UpdateProjectRequestSchema = z
  .object({
    name: ProjectNameSchema.optional(),
    defaultBranch: GitBranchNameSchema.optional(),
    defaultBranchAuto: z.boolean().optional(),
    branchPrefix: BranchPrefixSchema.optional(),
    color: ProjectColorSchema.optional(),
    initial: ProjectInitialSchema.optional(),
    useRepositoryAvatar: z.boolean().optional(),
    archived: z.boolean().optional(),
    settings: ProjectSettingsPatchSchema.optional(),
  })
  .refine(hasDefinedField, 'Nothing to update')
  .refine(
    (request) => request.defaultBranch === undefined || request.defaultBranchAuto !== true,
    'Choose a default branch or "auto", not both',
  );

/** Body of `PATCH /api/projects/:id`. */
export type UpdateProjectRequest = z.input<typeof UpdateProjectRequestSchema>;

/** The project scope of project-less sessions in routes and filters. */
export const NO_PROJECT = 'none';

/**
 * Schema of a project scope: a project id, or {@link NO_PROJECT} for the
 * sessions that belong to no project.
 */
export const ProjectScopeSchema = z.union([IdSchema, z.literal(NO_PROJECT)]);

/** A project id or {@link NO_PROJECT}. */
export type ProjectScope = z.infer<typeof ProjectScopeSchema>;

/**
 * Picks the default colour of a project from its name.
 *
 * @remarks
 * Deterministic (FNV-1a hash of the name), so a project keeps its colour
 * across reinstalls when it is created with the same name.
 *
 * @param name - Project name.
 * @returns One of {@link PROJECT_COLORS}.
 */
export function defaultProjectColor(name: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < name.length; index++) {
    hash ^= name.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return PROJECT_COLORS[hash % PROJECT_COLORS.length] ?? PROJECT_COLORS[0];
}

/**
 * Returns the default avatar initial of a project.
 *
 * @param name - Project name.
 * @returns Its first character (code point) after trimming, as written, or
 *   `?` for an empty name.
 */
export function projectInitial(name: string): string {
  return Array.from(name.trim())[0] ?? '?';
}

/** Longest slug {@link sessionSlug} returns. */
export const MAX_SESSION_SLUG_LENGTH = 40;

/**
 * Turns a session name into a branch-safe slug.
 *
 * @remarks
 * Accents are removed, letters lowercased, and every run of other
 * characters becomes one `-`; the result has at most
 * {@link MAX_SESSION_SLUG_LENGTH} characters and no `-` at either end.
 *
 * @param name - Session name, for example `Fix login (v2)`.
 * @returns The slug (`fix-login-v2`), or `session` when nothing is left.
 */
export function sessionSlug(name: string): string {
  const slug = name
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_SESSION_SLUG_LENGTH)
    .replace(/-+$/, '');
  return slug === '' ? 'session' : slug;
}

/**
 * Builds the branch of a worker session: `<prefix>/<slug>/root`.
 *
 * @remarks
 * `root` leaves room for sibling branches of the same worker
 * (`<prefix>/<slug>/<topic>`). The server makes the slug unique in the
 * project (`elf-run`, then `elf-run-2`) before calling this.
 *
 * @param prefix - The project's branch prefix ({@link BranchPrefixSchema}).
 * @param slug - The session's slug ({@link sessionSlug}).
 * @returns The branch name.
 */
export function workerBranchName(prefix: string, slug: string): string {
  return `${prefix}/${slug}/root`;
}
