import {
  applyProjectSettingsPatch,
  ProjectSettingsPatchSchema,
  UpdateProjectRequestSchema,
  type Project,
} from '@app/protocol';
import type { MockRequest, MockResponse } from '../contracts.ts';
import { error, json } from '../responses.ts';
import { fixtureTime } from '../shared/ids.ts';
import { settingsProject } from './data.ts';

/*
 * A stateful stand-in for the project routes in component tests (the mock
 * API stores nothing): `PATCH /api/projects/:id` applies the change as the
 * server will (`applyProjectSettingsPatch` for settings), later GETs answer
 * the result, and a test can hold an answer to look at the optimistic state,
 * or answer something else instead.
 */

/** A request held by {@link SettingsServer.hold}. */
export interface HeldAnswer {
  /** Lets the held request get its answer. */
  release: () => void;
}

/** What {@link settingsServer} returns. */
export interface SettingsServer {
  /** The project as stored now. */
  project: () => Project;
  /** Answers the project routes; pass as `renderApp`'s `respond`. */
  respond: (request: MockRequest) => Promise<MockResponse | undefined>;
  /** Holds the next PATCH answer until released. */
  hold: () => HeldAnswer;
  /** Answers the next PATCH with this response instead of applying it. */
  refuseNext: (response: MockResponse) => void;
}

/**
 * Applies a PATCH body to a project as the server does.
 *
 * @param project - The stored project.
 * @param body - The decoded request body.
 * @param version - Number of changes so far, for `updatedAt`.
 * @returns The project after, or null when the body is invalid.
 */
function applyPatch(project: Project, body: unknown, version: number): Project | null {
  const parsed = UpdateProjectRequestSchema.safeParse(body);
  if (!parsed.success) return null;
  const request = parsed.data;
  const next: Project = { ...project, updatedAt: fixtureTime(121 + version) };
  if (request.archived !== undefined) next.archivedAt = request.archived ? next.updatedAt : null;
  if (request.name !== undefined) next.name = request.name;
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
 * Creates the stand-in, starting from a project.
 *
 * @param initial - The stored project. Defaults to cctf-2 with the settings mockups' data.
 * @returns The server.
 */
export function settingsServer(initial: Project = settingsProject): SettingsServer {
  let stored = initial;
  let version = 0;
  let held: Promise<void> | null = null;
  let refusal: MockResponse | null = null;
  const path = `/api/projects/${initial.id}`;
  return {
    project: () => stored,
    hold: () => {
      let release = (): void => undefined;
      held = new Promise((resolve) => {
        release = resolve;
      });
      return {
        release: () => {
          release();
        },
      };
    },
    refuseNext: (response) => {
      refusal = response;
    },
    respond: async (request) => {
      if (request.method === 'GET' && request.pathname === '/api/projects') {
        return json(200, [stored]);
      }
      if (request.pathname !== path) return undefined;
      if (request.method === 'GET') return json(200, stored);
      if (request.method !== 'PATCH') return undefined;
      const wait = held;
      held = null;
      if (wait !== null) await wait;
      if (refusal !== null) {
        const answer = refusal;
        refusal = null;
        return answer;
      }
      version += 1;
      const next = applyPatch(stored, request.body, version);
      if (next === null) return error(400, 'Bad Request', 'Invalid project change');
      stored = next;
      return json(200, stored);
    },
  };
}
