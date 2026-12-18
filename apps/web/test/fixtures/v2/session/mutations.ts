import {
  CreateSessionRequestSchema,
  SessionDetailSchema,
  sessionSlug,
  workerBranchName,
  type AgentDriverId,
  type SessionDetail,
} from '@app/protocol';
import { fields } from '../responses.ts';
import { FIXTURE_NOW, fixtureId } from '../shared/ids.ts';
import { project } from '../shared/project.ts';

/** Id given to the session `POST /api/sessions` creates. */
export const CREATED_SESSION_ID = fixtureId(2, 100);

/**
 * What `POST /api/sessions` answers: a new session, starting, with its
 * sandbox being provisioned. In the cctf-2 project a worker gets its branch
 * (`ao/<slug>/root`) and the project's repository, as on the server. The
 * mock keeps no state: the new id is not known to the other routes.
 *
 * @param body - Request body (`name`, `repoUrl`, `driver`, `projectId`, `role`, `title`).
 * @returns The new session, parsed (schema defaults applied).
 */
export function createdSession(body: unknown): SessionDetail {
  const input = fields(body);
  const settings = CreateSessionRequestSchema.safeParse(body);
  const driver: AgentDriverId =
    input.driver === 'claude-code' || input.driver === 'codex' ? input.driver : 'fake';
  const name = typeof input.name === 'string' ? input.name.trim() : 'New session';
  const inProject = input.projectId === project.id;
  const role = input.role === 'orchestrator' || input.role === 'reviewer' ? input.role : 'worker';
  return SessionDetailSchema.parse({
    id: CREATED_SESSION_ID,
    name,
    status: 'provisioning',
    driver,
    model: settings.data?.model,
    effort: settings.data?.effort,
    repoUrl: inProject ? project.repoUrl : typeof input.repoUrl === 'string' ? input.repoUrl : null,
    projectId: inProject ? project.id : null,
    role,
    title: typeof input.title === 'string' ? input.title.trim() : null,
    branch:
      inProject && role === 'worker'
        ? workerBranchName(project.branchPrefix, sessionSlug(name))
        : null,
    sandboxId: fixtureId(3, 100),
    lastSeq: 1,
    createdAt: FIXTURE_NOW,
    updatedAt: FIXTURE_NOW,
    activity: 'starting',
    lastActivityAt: FIXTURE_NOW,
    sandbox: {
      id: fixtureId(3, 100),
      status: 'provisioning',
      provider: 'docker',
      providerRef: null,
      runnerConnected: false,
      statusReason: null,
      createdAt: FIXTURE_NOW,
      updatedAt: FIXTURE_NOW,
    },
  });
}

/**
 * What `PATCH /api/sessions/:id` answers: the session with the request's
 * title, pin and archive changes (nothing is stored).
 *
 * @param detail - The session.
 * @param body - Request body (`title`, `pinned`, `archived`).
 * @returns The updated session.
 */
export function patchedSession(detail: SessionDetail, body: unknown): SessionDetail {
  const input = fields(body);
  const next = { ...detail, updatedAt: FIXTURE_NOW };
  if (input.title === null || typeof input.title === 'string') next.title = input.title;
  if (typeof input.pinned === 'boolean') next.pinnedAt = input.pinned ? FIXTURE_NOW : null;
  if (typeof input.archived === 'boolean') next.archivedAt = input.archived ? FIXTURE_NOW : null;
  return SessionDetailSchema.parse(next);
}
