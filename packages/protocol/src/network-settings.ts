import { z } from 'zod';
import { type EgressRule, EgressModeSchema, EgressRuleTextSchema, isIpAddress } from './egress.js';
import { InstallationSettingSourceSchema } from './installation-settings.js';

/** Admin endpoint of the installation's network settings (Settings › Network). */
export const NETWORK_SETTINGS_PATH = '/api/settings/network';

/** Browser page of the network settings. */
export const NETWORK_SETTINGS_PAGE_PATH = '/settings/network';

/**
 * Most rules an administrator saves in the allowed hosts from the app.
 *
 * @remarks
 * A limit of the route only: the stored setting accepts every list
 * `ORCH_EGRESS_ALLOWLIST` accepted, so an imported list may be longer and
 * keeps working; it must be shortened to be saved again.
 */
export const MAX_ALLOWED_HOST_RULES = 1000;

/**
 * Writes a rule as text, the way {@link EgressRuleTextSchema} reads it back:
 * `host`, `*.domain`, `host:port`, or `[v6]:port` for an IPv6 address with a
 * port.
 *
 * @param rule - A parsed rule.
 * @returns Its text.
 */
export function formatEgressRule(rule: EgressRule): string {
  const host = rule.wildcard ? `*.${rule.host}` : rule.host;
  if (rule.port === null) return host;
  const bracketed = isIpAddress(rule.host) && rule.host.includes(':') ? `[${host}]` : host;
  return `${bracketed}:${String(rule.port)}`;
}

/**
 * Where the allowed hosts in effect come from.
 *
 * @remarks
 * `default`: nothing is stored, the built-in list alone. `environment`:
 * `ORCH_EGRESS_ALLOWLIST` still decides, as the import at start-up has not
 * taken it yet; saving from the app replaces it. The other sources are
 * those of the settings store.
 */
export const NetworkSettingSourceSchema = z.union([
  z.literal('default'),
  InstallationSettingSourceSchema,
]);

/** One of {@link NetworkSettingSourceSchema}. */
export type NetworkSettingSource = z.infer<typeof NetworkSettingSourceSchema>;

/**
 * The hosts restricted sandboxes may reach, as the page edits them: whether
 * the built-in list is included, and the rules the administrators added.
 */
export const NetworkAllowedHostsSchema = z.strictObject({
  builtIn: z.boolean(),
  rules: z.array(EgressRuleTextSchema).max(MAX_ALLOWED_HOST_RULES),
});

/** See {@link NetworkAllowedHostsSchema}. */
export type NetworkAllowedHosts = z.infer<typeof NetworkAllowedHostsSchema>;

/** The body of `PUT` {@link NETWORK_SETTINGS_PATH}. */
export const UpdateNetworkSettingsSchema = z.strictObject({
  allowedHosts: NetworkAllowedHostsSchema,
});

/** See {@link UpdateNetworkSettingsSchema}. */
export type UpdateNetworkSettings = z.infer<typeof UpdateNetworkSettingsSchema>;

/**
 * The answer of {@link NETWORK_SETTINGS_PATH}: the allowed hosts in effect,
 * where they come from, and what the page shows read-only.
 *
 * @remarks
 * `allowedHosts.rules` is not capped here: an imported list may hold more
 * than {@link MAX_ALLOWED_HOST_RULES} rules. `egressMode` is a deployment
 * choice (the `restricted.yml` overlay): the allowed hosts apply in
 * `restricted` mode only. `builtInHosts` is the built-in list.
 */
export const NetworkSettingsSchema = z.object({
  egressMode: EgressModeSchema,
  allowedHosts: z.object({ builtIn: z.boolean(), rules: z.array(z.string()) }),
  builtInHosts: z.array(z.string()),
  source: NetworkSettingSourceSchema,
  updatedAt: z.iso.datetime({ offset: true }).nullable(),
  /** The environment variable the allowed hosts were taken from. */
  legacyVariable: z.string(),
});

/** See {@link NetworkSettingsSchema}. */
export type NetworkSettings = z.infer<typeof NetworkSettingsSchema>;
