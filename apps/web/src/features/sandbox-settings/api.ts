import {
  type PolicySettings,
  PolicySettingsSchema,
  SANDBOX_SETTINGS_ROUTE,
  sandboxSizePolicyPath,
  type SandboxSizeUpdate,
  type SandboxSettingsUpdate,
  type SandboxSettingsView,
  SandboxSettingsViewSchema,
} from '@app/protocol';
import { queryOptions } from '@tanstack/react-query';
import { apiJson } from '../../lib/http';

/** Query keys of the sandbox settings page. */
export const sandboxSettingsKeys = {
  /** The installation's sandbox settings. */
  settings: ['settings', 'sandboxes'] as const,
  /**
   * An organization's policy: the key the other pages that read it use
   * too, so all of them show the same saved values.
   * @param organizationId - The organization.
   * @returns The key.
   */
  policy: (organizationId: string) => ['policies', organizationId] as const,
};

/**
 * Reads the installation's sandbox settings.
 * @returns The query options.
 */
export function sandboxSettingsQuery() {
  return queryOptions({
    queryKey: sandboxSettingsKeys.settings,
    queryFn: ({ signal }) =>
      apiJson('GET', SANDBOX_SETTINGS_ROUTE, SandboxSettingsViewSchema, undefined, signal),
  });
}

/**
 * Saves sandbox settings (instance administrators).
 * @param update - The settings to change.
 * @returns The settings after the change.
 */
export function saveSandboxSettings(update: SandboxSettingsUpdate): Promise<SandboxSettingsView> {
  return apiJson('PUT', SANDBOX_SETTINGS_ROUTE, SandboxSettingsViewSchema, update);
}

/**
 * The path of an organization's policy.
 * @param organizationId - The organization.
 * @returns The API path.
 */
function policyPath(organizationId: string): string {
  return `/api/organizations/${organizationId}/policies`;
}

/**
 * Reads an organization's policy with the bounds of its size tiers.
 * @param organizationId - The organization.
 * @returns The query options.
 */
export function policyQuery(organizationId: string) {
  return queryOptions({
    queryKey: sandboxSettingsKeys.policy(organizationId),
    queryFn: ({ signal }) =>
      apiJson('GET', policyPath(organizationId), PolicySettingsSchema, undefined, signal),
  });
}

/**
 * Saves the size tiers of an organization's policy. Only the tiers change:
 * the server keeps every other field as it has it.
 * @param organizationId - The organization.
 * @param size - The three tiers; a tier or resource left out inherits.
 * @returns The saved policy and its bounds.
 */
export function saveSandboxSize(
  organizationId: string,
  size: SandboxSizeUpdate,
): Promise<PolicySettings> {
  return apiJson('PUT', sandboxSizePolicyPath(organizationId), PolicySettingsSchema, size);
}
