import {
  applyProjectSettingsPatch,
  ProjectSettingsPatchSchema,
  type Project,
  type SessionRole,
  type UpdateProjectRequest,
} from '@app/protocol';
import {
  useIsMutating,
  useMutation,
  useQueryClient,
  type MutationKey,
  type QueryClient,
} from '@tanstack/react-query';
import { projectKeys } from '../projects/queries';
import { patchProject } from './api';

/*
 * The active save updates the projects feature's queries optimistically.
 * Each project runs its saves in order, and the server's answer or the
 * rollback is applied before the next save starts.
 * The server can reject settings writes before the settings routes land.
 * The response check also detects older servers that acknowledged those
 * writes without applying them.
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
  if (request.useRepositoryAvatar !== undefined) {
    next.repositoryAvatar = {
      enabled: request.useRepositoryAvatar,
      url: project.repositoryAvatar?.url ?? null,
    };
  }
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
  if (request.archived !== undefined)
    checks.push((answer.archivedAt !== null) === request.archived);
  if (request.name !== undefined) checks.push(answer.name === expected.name);
  if (request.branchPrefix !== undefined)
    checks.push(answer.branchPrefix === expected.branchPrefix);
  if (request.useRepositoryAvatar !== undefined)
    checks.push(answer.repositoryAvatar?.enabled === request.useRepositoryAvatar);
  if (request.defaultBranch !== undefined) {
    checks.push(answer.defaultBranch === expected.defaultBranch && !answer.defaultBranchAuto);
  }
  if (request.defaultBranchAuto !== undefined) {
    checks.push(answer.defaultBranchAuto === request.defaultBranchAuto);
  }
  const settings = request.settings;
  if (settings?.agentExecutionMode !== undefined) {
    checks.push(answer.settings.agentExecutionMode === expected.settings.agentExecutionMode);
  }
  if (settings?.mcpServers !== undefined) {
    checks.push(sameValue(answer.settings.mcpServers, expected.settings.mcpServers));
  }
  if (settings?.shareOrchestratorSandbox !== undefined) {
    checks.push(
      answer.settings.shareOrchestratorSandbox === expected.settings.shareOrchestratorSandbox,
    );
  }
  if (settings?.sandboxIdleStopMinutes !== undefined) {
    checks.push(
      answer.settings.sandboxIdleStopMinutes === expected.settings.sandboxIdleStopMinutes,
    );
  }
  if (settings?.sandboxImage !== undefined) {
    checks.push(sameValue(answer.settings.sandboxImage, expected.settings.sandboxImage));
  }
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
  queryClient.setQueriesData<Project[]>({ queryKey: projectKeys.list }, (list) =>
    list?.map((entry) => (entry.id === project.id ? project : entry)),
  );
}

/**
 * Optimistic mutation that saves a change in the project's shared queue.
 *
 * @param projectId - The project.
 * @param mutationKey - Identifies saves of a particular agent role, when applicable.
 * @returns The mutation; its error is an `ApiRequestError` or a
 *   {@link SettingNotSavedError}.
 */
export function useProjectPatch(projectId: string, mutationKey?: MutationKey) {
  const queryClient = useQueryClient();
  return useMutation<Project, Error, UpdateProjectRequest>({
    mutationKey,
    scope: { id: `project-settings:${projectId}` },
    mutationFn: async (request) => {
      // TanStack serializes mutationFn within a scope. onMutate can run while another save is active.
      const key = projectKeys.project(projectId);
      await queryClient.cancelQueries({ queryKey: key });
      const previous = queryClient.getQueryData<Project>(key);
      const expected = previous === undefined ? undefined : optimisticProject(previous, request);
      if (expected !== undefined) storeProject(queryClient, expected);

      let answer: Project;
      try {
        answer = await patchProject(projectId, request);
      } catch (error) {
        if (previous !== undefined) storeProject(queryClient, previous);
        throw error;
      }

      storeProject(queryClient, answer);
      if (!changeApplied(request, expected ?? optimisticProject(answer, request), answer)) {
        throw new SettingNotSavedError();
      }
      return answer;
    },
  });
}

/**
 * Saves one agent role and tracks queued or running saves across tab mounts.
 *
 * @param projectId - The project.
 * @param role - The role whose settings are edited.
 * @returns The project mutation and whether a save for this role is pending.
 */
export function useProjectAgentPatch(projectId: string, role: SessionRole) {
  const key = ['project-settings', projectId, 'agent', role];
  const patch = useProjectPatch(projectId, key);
  const pending = useIsMutating({ mutationKey: key, exact: true }) > 0;
  return { patch, pending };
}
