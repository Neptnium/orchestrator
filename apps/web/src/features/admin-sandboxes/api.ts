import {
  ADMIN_SANDBOXES_PATH,
  AdminSandboxListSchema,
  adminSandboxActionPath,
  type AdminSandboxAction,
  type AdminSandboxList,
  type AdminSandboxStateFilter,
} from '@app/protocol';
import { ApiRequestError, apiJson, apiVoid } from '../../lib/http';

/*
 * The admin sandboxes routes of the REST API (docs/protocol.md, "Admin
 * sandboxes"), for organization administrators and the instance admin.
 */

/** Filters of the list, as the page holds them. */
export interface AdminSandboxFilters {
  state: AdminSandboxStateFilter;
  /** A location id, or undefined for every location. */
  location?: string;
  /** One organization, or undefined for the server's default scope. */
  organizationId?: string;
  /** Sandboxes whose unpushed changes the server computes (the reset confirmation). */
  changesFor?: readonly string[];
}

/**
 * `GET /api/admin/sandboxes`: the live sandboxes the caller governs.
 *
 * @param filters - State, location and organization.
 * @param signal - Cancels the request.
 * @returns The list.
 * @throws ApiRequestError: 403 `admin_required`, 404 on a server without the screen.
 */
export function fetchAdminSandboxes(
  filters: AdminSandboxFilters,
  signal?: AbortSignal,
): Promise<AdminSandboxList> {
  const search = new URLSearchParams({ state: filters.state });
  if (filters.location !== undefined) search.set('location', filters.location);
  if (filters.organizationId !== undefined) search.set('organizationId', filters.organizationId);
  if (filters.changesFor !== undefined && filters.changesFor.length > 0)
    search.set('changesFor', filters.changesFor.join(','));
  return apiJson(
    'GET',
    `${ADMIN_SANDBOXES_PATH}?${search.toString()}`,
    AdminSandboxListSchema,
    undefined,
    signal,
  );
}

/**
 * `POST /api/organizations/:id/sandboxes/:sandboxId/<action>`.
 *
 * @param organizationId - Organization of the sandbox.
 * @param sandboxId - The sandbox.
 * @param action - Suspend, wake or stop.
 * @returns Resolves once the server accepted the action (204).
 * @throws ApiRequestError: 409 when the sandbox's state refuses the action.
 */
export function runAdminSandboxAction(
  organizationId: string,
  sandboxId: string,
  action: AdminSandboxAction,
): Promise<void> {
  return apiVoid('POST', adminSandboxActionPath(organizationId, sandboxId, action));
}

/**
 * Tells whether the account may not list sandboxes.
 *
 * @param error - Any thrown value.
 * @returns True for a 403.
 */
export function isAdminRequired(error: unknown): boolean {
  return error instanceof ApiRequestError && error.status === 403;
}

/**
 * Tells whether the server has no admin sandboxes screen (a 404 or 501).
 *
 * @param error - Any thrown value.
 * @returns True for such an answer.
 */
export function isMissingRoute(error: unknown): boolean {
  return error instanceof ApiRequestError && (error.status === 404 || error.status === 501);
}
