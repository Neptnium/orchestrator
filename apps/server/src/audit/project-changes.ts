import { type AuditAction, type Project, type UpdateProjectRequestSchema } from '@app/protocol';
import type { z } from 'zod';

/** One audit event a project update records: its action and details. */
export interface ProjectChange {
  /** The action to record. */
  action: AuditAction;
  /** Its details. */
  metadata: Record<string, unknown>;
}

/**
 * The audit events of a project update: a rename (with the former name), an
 * archiving or its undo, a settings change (the names of the changed
 * sections, never their content: scripts may quote a secret), and the other
 * fields (their names and values).
 *
 * @param update - The validated update.
 * @param before - The project before the update, when it could be read.
 * @returns The events, in that order; empty when nothing is recorded.
 */
export function projectChanges(
  update: z.output<typeof UpdateProjectRequestSchema>,
  before: Project | null,
): ProjectChange[] {
  const changes: ProjectChange[] = [];
  if (update.name !== undefined) {
    changes.push({
      action: 'project.rename',
      metadata: { name: update.name, previousName: before?.name },
    });
  }
  if (update.archived !== undefined) {
    changes.push({
      action: update.archived ? 'project.archive' : 'project.unarchive',
      metadata: {},
    });
  }
  if (update.settings !== undefined) {
    const entries = Object.entries(update.settings) as [string, unknown][];
    const sections = entries.flatMap(([section, value]) =>
      value !== null && typeof value === 'object' && !Array.isArray(value)
        ? Object.keys(value as Record<string, unknown>).map((key) => `${section}.${key}`)
        : [section],
    );
    changes.push({ action: 'project.settings_update', metadata: { sections } });
  }
  const fields = {
    defaultBranch: update.defaultBranch,
    defaultBranchAuto: update.defaultBranchAuto,
    branchPrefix: update.branchPrefix,
    color: update.color,
    initial: update.initial,
  };
  const changed = Object.entries(fields).filter(([, value]) => value !== undefined);
  if (changed.length > 0) {
    changes.push({
      action: 'project.update',
      metadata: { fields: changed.map(([field]) => field), ...Object.fromEntries(changed) },
    });
  }
  return changes;
}
/**
 * A repository URL as the audit log keeps it: its origin and path. A query
 * or a fragment can carry a signature, which no redaction rule knows.
 *
 * @param repoUrl - The project's repository URL (no credentials: the schema refuses them).
 * @returns `https://host/path`, or undefined when it is not a URL.
 */
export function repositoryAddress(repoUrl: string): string | undefined {
  const url = URL.parse(repoUrl);
  return url === null ? undefined : `${url.origin}${url.pathname}`;
}
