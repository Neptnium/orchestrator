import {
  ADMIN_SANDBOXES_PATH,
  AdminSandboxListQuerySchema,
  PRIVATE_SESSION_TITLE,
  type AdminSandboxRow,
} from '@app/protocol';
import type { FixtureContribution } from '../contracts.ts';
import { error, json, noContent } from '../responses.ts';
import { fixtureId } from '../shared/ids.ts';
import {
  adminSandboxList,
  adminSandboxRows,
  adminSandboxSamples,
  unpushedSandboxIds,
} from './data.ts';

declare module '../contracts.ts' {
  interface MockApiOptions {
    /** The live sandboxes the server holds; the samples by default. */
    adminSandboxRows?: AdminSandboxRow[];
    /** True when the provider does not answer. */
    adminSandboxesUnreachable?: boolean;
    /** A server state: `forbidden` (not an admin), `error` (the list fails). */
    adminSandboxesState?: 'forbidden' | 'error';
    /** Sandboxes with unpushed changes, for `changesFor`; the long backfill by default. */
    adminSandboxUnpushed?: readonly string[];
  }
}

/**
 * The live sessions a changes check lists for a sample row: its session,
 * and for a shared sample another member's private conversation.
 *
 * @param row - The sample row.
 * @returns The sessions, oldest first.
 */
function sessionsOfRow(row: AdminSandboxRow): { id: string; title: string; owner: string }[] {
  if (row.session === null) return [];
  const own = { id: row.session.id, title: row.session.title, owner: row.session.owner.name };
  if (row.sessionCount < 2) return [own];
  return [own, { id: fixtureId(97, 401), title: PRIVATE_SESSION_TITLE, owner: 'alex@example.com' }];
}

const ACTION_PATH = /^\/api\/organizations\/[^/]+\/sandboxes\/[^/]+\/(sleep|wake|stop|reset)$/;

export default {
  samples: adminSandboxSamples,
  routes: [
    {
      method: 'GET',
      path: ADMIN_SANDBOXES_PATH,
      respond: (request, options) => {
        if (options.adminSandboxesState === 'forbidden')
          return json(403, {
            statusCode: 403,
            error: 'Forbidden',
            message: 'An organization administrator must list sandboxes',
            code: 'admin_required',
          });
        if (options.adminSandboxesState === 'error')
          return error(500, 'Internal Server Error', 'Service temporarily unavailable');
        const parsed = AdminSandboxListQuerySchema.safeParse(
          Object.fromEntries(request.searchParams),
        );
        if (!parsed.success) return error(400, 'Bad Request', parsed.error.message);
        const me = options.organizationAccount;
        const admin = me?.admin === true;
        const organizationId =
          parsed.data.organizationId ?? (admin ? undefined : me?.currentOrganization?.id);
        const asked = new Set(parsed.data.changesFor ?? []);
        const unpushed = new Set(options.adminSandboxUnpushed ?? unpushedSandboxIds);
        const rows = (options.adminSandboxRows ?? adminSandboxRows)
          .filter((row) => organizationId === undefined || row.organization?.id === organizationId)
          .map((row) => ({
            ...row,
            ...(asked.has(row.sandboxId)
              ? {
                  unpushedChanges: unpushed.has(row.sandboxId),
                  sessions: sessionsOfRow(row),
                }
              : {}),
          }));
        return json(
          200,
          adminSandboxList(
            rows,
            parsed.data.state,
            parsed.data.location,
            organizationId === undefined,
            options.adminSandboxesUnreachable !== true,
          ),
        );
      },
    },
    { method: 'POST', path: ACTION_PATH, respond: () => noContent() },
  ],
} satisfies FixtureContribution;
