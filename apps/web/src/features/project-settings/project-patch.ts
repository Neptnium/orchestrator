import {
  applyProjectSettingsPatch,
  ProjectSettingsPatchSchema,
  type Project,
  type UpdateProjectRequest,
} from '@app/protocol';
import { useMutation, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { projectKeys } from '../projects/queries';
import { patchProject } from './api';

/*
 * Saving a project's fields and settings: the change shows at once
 * (optimistic: written into the projects feature's queries, so the sidebar
 * follows), goes back on an error, and the server's answer replaces it.
 * A server that answers without applying the change (one older than the
 * project settings routes: it ignores `settings` and `defaultBranchAuto`)
 * is reported as an error instead of passing for a save.
 */

/** Thrown when the server answered but did not store what was asked. */
export class SettingNotSavedError extends Error {
  override readonly name = 'SettingNotSavedError';

  /** Creates the error with the message the forms show. */
  constructor() {
    super('This server does not save this setting yet.');
  }
}

/**
 * The project as it will be once a change is saved.
 *
 * @param project - The project before.
 * @param request - The change (fields valid per `UpdateProjectRequestSchema`).
 * @returns The project after, with the same `updatedAt`.
 */
export function optimisticProject(project: Project, request: UpdateProjectRequest): Project {
  const next: Project = { ...project };
  if (request.name !== undefined) next.name = request.name.trim();
  if (request.branchPrefix !== undefined) next.branchPrefix = request.branchPrefix;
  if (request.defaultBranch !== undefined) {
    next.defaultBranch = request.defaultBranch;
    next.defaultBranchAuto = false;
  }
  if (request.defaultBranchAuto !== undefined) next.defaultBranchAuto = request.defaultBranchAuto;
  if (request.settings !== undefined) {
    next.settings = applyProjectSettingsPatch(
      project.settings,
      ProjectSettingsPatchSchema.parse(request.settings),
    );
  }
  return next;
}

/**
 * Compares two JSON values by content (key order ignored).
 *
 * @param a - A value.
 * @param b - Another value.
 * @returns True when they hold the same data.
 */
export function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, index) => sameValue(item, b[index]));
  }
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  return [...keys].every((key) => sameValue(left[key], right[key]));
}

/**
 * Tells whether the server's answer holds every change a request asked for.
 *
 * @param request - The change sent.
 * @param expected - {@link optimisticProject} of the project before.
 * @param answer - The project the server answered.
 * @returns True when each requested field has its new value.
 */
export function changeApplied(
  request: UpdateProjectRequest,
  expected: Project,
  answer: Project,
): boolean {
  const checks: boolean[] = [];
  if (request.name !== undefined) checks.push(answer.name === expected.name);
  if (request.branchPrefix !== undefined)
    checks.push(answer.branchPrefix === expected.branchPrefix);
  if (request.defaultBranch !== undefined) {
    checks.push(answer.defaultBranch === expected.defaultBranch && !answer.defaultBranchAuto);
  }
  if (request.defaultBranchAuto !== undefined) {
    checks.push(answer.defaultBranchAuto === request.defaultBranchAuto);
  }
  const settings = request.settings;
  if (settings?.agents !== undefined) {
    for (const role of ['worker', 'orchestrator', 'reviewer'] as const) {
      if (settings.agents[role] !== undefined) {
        checks.push(sameValue(answer.settings.agents[role], expected.settings.agents[role]));
      }
    }
  }
  if (settings?.workerAutomation !== undefined) {
    checks.push(sameValue(answer.settings.workerAutomation, expected.settings.workerAutomation));
  }
  if (settings?.scripts?.setup !== undefined) {
    checks.push(sameValue(answer.settings.scripts.setup, expected.settings.scripts.setup));
  }
  if (settings?.scripts?.cleanup !== undefined) {
    checks.push(sameValue(answer.settings.scripts.cleanup, expected.settings.scripts.cleanup));
  }
  return checks.every(Boolean);
}

/**
 * Writes a project into the projects feature's queries (detail and list).
 *
 * @param queryClient - The query client.
 * @param project - The project to show.
 */
export function storeProject(queryClient: QueryClient, project: Project): void {
  queryClient.setQueryData(projectKeys.project(project.id), project);
  queryClient.setQueryData<Project[]>(projectKeys.list, (list) =>
    list?.map((entry) => (entry.id === project.id ? project : entry)),
  );
}

/** What the optimistic update remembers, to roll back. */
interface PatchContext {
  /** The project before the change, if it was loaded. */
  previous: Project | undefined;
}

/**
 * Mutation that saves a change of a project, optimistically.
 *
 * @param projectId - The project.
 * @returns The mutation; its error is an `ApiRequestError` or a
 *   {@link SettingNotSavedError}.
 */
export function useProjectPatch(projectId: string) {
  const queryClient = useQueryClient();
  return useMutation<Project, Error, UpdateProjectRequest, PatchContext>({
    mutationFn: async (request) => {
      const before = queryClient.getQueryData<Project>(projectKeys.project(projectId));
      const answer = await patchProject(projectId, request);
      const expected = optimisticProject(before ?? answer, request);
      if (!changeApplied(request, expected, answer)) {
        // The answer is what the server holds: show it, then report.
        storeProject(queryClient, answer);
        throw new SettingNotSavedError();
      }
      return answer;
    },
    onMutate: async (request) => {
      await queryClient.cancelQueries({ queryKey: projectKeys.project(projectId) });
      const previous = queryClient.getQueryData<Project>(projectKeys.project(projectId));
      if (previous !== undefined) storeProject(queryClient, optimisticProject(previous, request));
      return { previous };
    },
    onError: (_error, _request, context) => {
      if (context?.previous !== undefined) storeProject(queryClient, context.previous);
    },
    onSuccess: (project) => {
      storeProject(queryClient, project);
    },
  });
}
