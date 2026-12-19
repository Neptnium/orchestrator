import { Inject, Injectable } from '@nestjs/common';
import {
  accessDenial,
  splitOrganizationContext,
  splitProjectMemory,
  type Me,
  type SessionInstructionPart,
  type SessionInstructions,
} from '@app/protocol';
import { secrets } from '../common/secrets.js';
import { DATABASE, type Db } from '../db/database.js';
import {
  OrganizationAccess,
  organizationActor,
  projectActor,
} from '../organizations/organization-access.js';

/**
 * Reads what a session's agent was told beyond the built-in instructions:
 * the organization's instructions, the context block and the memory block
 * captured when the session was created (`sessions.agent_instructions`).
 *
 * @remarks
 * A session reader gets each part only with that part's own right, as on
 * the pages that show it: the organization's instructions with
 * `organization.agent_instructions.read`, the context block with
 * `organization.context.read`, the memory block with `project.memory.read`
 * on the session's project; both project parts also need read access to the
 * project itself, which a Watch grant or share link of the session alone
 * does not give. A withheld part is null and listed in `hidden`.
 * Every part is redacted of the server's known secrets on the way out.
 */
@Injectable()
export class SessionInstructionsService {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(OrganizationAccess) private readonly access: OrganizationAccess,
  ) {}

  /**
   * Reads a session's captured instructions, part by part.
   *
   * @param user - Caller.
   * @param sessionId - Session.
   * @returns The parts the caller may read.
   * @throws HttpException 404 when the caller cannot read the session.
   */
  async read(user: Me, sessionId: string): Promise<SessionInstructions> {
    const scope = await this.access.checkSession(user, sessionId, 'session.read');
    const session = await this.db
      .selectFrom('sessions')
      .select(['role', 'agent_instructions', 'agent_account_organization_id'])
      .where('id', '=', sessionId)
      .executeTakeFirstOrThrow();
    const { organization: rest, memory } = splitProjectMemory(session.agent_instructions);
    const { organization, context } = splitOrganizationContext(rest);
    // A project-less session took its organization's instructions from its account's organization.
    const organizationId = scope.organization_id ?? session.agent_account_organization_id;
    const actor =
      organizationId === null ? null : await organizationActor(this.db, organizationId, user);
    const mayOrganization = (action: Parameters<typeof accessDenial>[1]): boolean =>
      actor === null || accessDenial(actor, action) === null;
    // Context and memory describe the project: they need read access to the project itself,
    // not only to this session (a Watch grant or a share link gives the session alone).
    const project =
      scope.project_id === null ? null : await this.projectReader(user, scope.project_id);
    const projectReadable = scope.project_id === null || project !== null;
    const mayMemory =
      scope.project_id === null ||
      (project !== null && accessDenial(project, 'project.memory.read') === null);
    const parts: Record<SessionInstructionPart, { text: string; allowed: boolean }> = {
      organization: {
        text: organization,
        allowed: mayOrganization('organization.agent_instructions.read'),
      },
      context: {
        text: context,
        allowed: projectReadable && mayOrganization('organization.context.read'),
      },
      memory: { text: memory, allowed: mayMemory },
    };
    const hidden = (Object.keys(parts) as SessionInstructionPart[]).filter(
      (part) => !parts[part].allowed,
    );
    // Context and memory were redacted when saved; the organization's Markdown was not, and a
    // secret registered since may appear in any part: redact everything on the way out.
    const shown = (part: SessionInstructionPart): string | null =>
      parts[part].allowed ? secrets.redact(parts[part].text) : null;
    return {
      role: session.role,
      organization: shown('organization'),
      context: shown('context'),
      memory: shown('memory'),
      hidden,
    };
  }

  // The caller's role in a project they can read as a member, or null: a session-only reader
  // (Watch grant, share link) gets null, so the project's parts are hidden, not a 404.
  private async projectReader(user: Me, projectId: string) {
    try {
      return await projectActor(this.db, projectId, user, false);
    } catch {
      return null;
    }
  }
}
