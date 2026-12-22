import { z } from 'zod';
import {
  type EgressRule,
  EgressModeSchema,
  EgressRuleTextSchema,
  isIpAddress,
  MAX_EGRESS_RULE_LENGTH,
  normalizeEgressHost,
  parseEgressRule,
} from './egress.js';
import { InstallationSettingSourceSchema } from './installation-settings.js';
import { OrganizationPolicySchema } from './organization-policies.js';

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
 * Longest text {@link formatEgressRule} writes: `*.`, a host name of 253
 * characters, `:` and a five-digit port. Longer than a typed rule
 * (`MAX_EGRESS_RULE_LENGTH`): normalizing a host can lengthen it (IDNA).
 */
export const MAX_ALLOWED_HOST_RULE_LENGTH = 2 + 253 + 6;

/** A normalized name with an optional wildcard and port, as the formatter writes it. */
const NORMALIZED_RULE_PATTERN = /^(\*\.)?([a-z0-9._-]+)(?::(\d{1,5}))?$/;

/**
 * Reads a rule of the allowed hosts: what `parseEgressRule` reads, and the
 * normalized text {@link formatEgressRule} writes, which can be longer than
 * a typed rule may be.
 *
 * @remarks
 * Past `MAX_EGRESS_RULE_LENGTH`, only normalized text is read (lowercase
 * ASCII, a host `normalizeEgressHost` leaves as it is), so the IDNA work
 * stays bounded by the typed-rule limit. The other refusals are
 * `parseEgressRule`'s.
 *
 * @param text - The rule's text.
 * @returns The rule, or null when the text is not one.
 */
export function parseAllowedHostRule(text: string): EgressRule | null {
  const typed = parseEgressRule(text);
  if (typed !== null) return typed;
  const trimmed = text.trim();
  if (trimmed.length <= MAX_EGRESS_RULE_LENGTH || trimmed.length > MAX_ALLOWED_HOST_RULE_LENGTH) {
    return null;
  }
  const match = NORMALIZED_RULE_PATTERN.exec(trimmed);
  const host = match?.[2];
  if (match === null || host === undefined || normalizeEgressHost(host) !== host) return null;
  const port = match[3] === undefined ? null : Number(match[3]);
  if (port !== null && (port < 1 || port > 65_535)) return null;
  const wildcard = match[1] !== undefined;
  if (wildcard && (isIpAddress(host) || !host.includes('.'))) return null;
  return { host, wildcard, port };
}

/** Schema of a rule of the allowed hosts, see {@link parseAllowedHostRule}. */
export const AllowedHostRuleTextSchema = z
  .string()
  .trim()
  .min(1)
  .max(MAX_ALLOWED_HOST_RULE_LENGTH)
  .refine(
    (text) => parseAllowedHostRule(text) !== null,
    'Expected a host name, *.domain or an IP address, with an optional :port',
  );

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
  rules: z.array(AllowedHostRuleTextSchema).max(MAX_ALLOWED_HOST_RULES),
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

/**
 * Endpoint that changes only the network rules of an organization's policy
 * (`PUT`, Settings › Network, "Project rules").
 *
 * @param organizationId - The organization.
 * @returns The path.
 */
export function organizationNetworkPolicyPath(organizationId: string): string {
  return `/api/organizations/${organizationId}/policies/network`;
}

/**
 * The body of `PUT` {@link organizationNetworkPolicyPath}: the three network
 * rules of the policy, each stated. The server writes them into the stored
 * policy in one transaction and leaves every other field as it is.
 *
 * @remarks
 * `requireRestrictedEgress: false` and a `null` list remove the field from
 * the policy: no requirement, no limit. An empty list allows nothing.
 * `allowedExtraHosts` keeps the wire format both versions read during a
 * rolling update: `null`, projects can add their own hosts; `[]`, they
 * cannot. A pattern list, which a page of the previous version still sends,
 * counts as `null`, as a stored one does.
 */
export const UpdateNetworkPolicySchema = z.strictObject({
  requireRestrictedEgress: z.boolean(),
  allowedExtraHosts: z.array(EgressRuleTextSchema).max(100).nullable(),
  allowedMcpServers: OrganizationPolicySchema.shape.allowedMcpServers.unwrap().nullable(),
});

/** See {@link UpdateNetworkPolicySchema}. */
export type UpdateNetworkPolicy = z.infer<typeof UpdateNetworkPolicySchema>;
