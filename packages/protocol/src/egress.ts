import { z } from 'zod';

/*
 * Restricted network egress for sandboxes (docs/protocol.md, "Network
 * egress"). In `restricted` mode a sandbox has no route out: its only way
 * to the internet is the egress proxy, which asks the server, for each new
 * destination, whether the sandbox may reach it. The server decides from an
 * allowlist of host rules: the installation's (`ORCH_EGRESS_ALLOWLIST`),
 * the configured git hosts and the project's additions. Everything here is
 * pure (no `node:` import): the server, the proxy and the browser share it.
 */

/**
 * How sandboxes reach the internet, an installation setting
 * (`ORCH_EGRESS_MODE`):
 * - `open`: directly, as before restricted egress existed (the default);
 * - `restricted`: only through the egress proxy, to allowed hosts.
 */
export const EGRESS_MODES = ['open', 'restricted'] as const;

/** Schema of an egress mode, see {@link EGRESS_MODES}. */
export const EgressModeSchema = z.enum(EGRESS_MODES);

/** An egress mode, see {@link EGRESS_MODES}. */
export type EgressMode = z.infer<typeof EgressModeSchema>;

/** Ports a rule without a port allows: plain HTTP and HTTPS. */
export const EGRESS_DEFAULT_PORTS: readonly number[] = [80, 443];

/** Longest allowlist rule, in characters. */
export const MAX_EGRESS_RULE_LENGTH = 260;

/** Most rules a project may add to the allowlist. */
export const MAX_PROJECT_EGRESS_HOSTS = 100;

/**
 * One allowlist rule, parsed by {@link parseEgressRule}.
 *
 * @remarks
 * Written `host`, `*.domain` or an IP address, each with an optional
 * `:port` (`[v6]:port` for IPv6). Without a port the rule allows
 * {@link EGRESS_DEFAULT_PORTS}.
 */
export interface EgressRule {
  /**
   * Host name (lowercase ASCII, no trailing dot) or IP address (IPv6
   * without brackets), as {@link normalizeEgressHost} returns it.
   */
  host: string;
  /** True for `*.domain`: every name under `host`, not `host` itself. */
  wildcard: boolean;
  /** The only port allowed, or null for {@link EGRESS_DEFAULT_PORTS}. */
  port: number | null;
}

/** A host name label: letters, digits, `-` and `_`, not starting or ending with `-`. */
const LABEL_PATTERN = /^(?!-)[a-z0-9_-]{1,63}(?<!-)$/;

/** Dotted-quad IPv4 address, as `URL` normalizes one. */
const IPV4_PATTERN =
  /^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

/**
 * Normalizes a destination host the way the proxy and the server compare it.
 *
 * @remarks
 * The WHATWG URL parser does the work, the same in Node and in browsers:
 * lowercase, IDNA to ASCII (`bücher.example` → `xn--bcher-kva.example`),
 * every IPv4 spelling to a dotted quad (`0x7f.1` → `127.0.0.1`) and IPv6
 * to its canonical text. The result must then be a dotted quad, an IPv6
 * address, or a name of 1 to 127 labels and at most 253 characters, with
 * at least one letter in its last label. So a rule and a destination
 * written differently but naming the same host compare equal.
 *
 * @param host - Host as written: a name, an IPv4 address, or an IPv6
 *   address with or without brackets. A trailing dot is ignored.
 * @returns The normalized host (IPv6 without brackets), or null when it is not one.
 */
export function normalizeEgressHost(host: string): string | null {
  let text = host.trim();
  if (text === '' || text.length > 255 || /[\s/\\?#@%]/.test(text)) return null;
  const bracketed = text.startsWith('[') && text.endsWith(']');
  if (!bracketed && text.includes(':')) {
    // A bare IPv6 address: brackets for the URL parser.
    text = `[${text}]`;
  }
  let hostname: string;
  try {
    hostname = new URL(`http://${text}/`).hostname;
  } catch {
    return null;
  }
  if (hostname.startsWith('[')) return hostname.slice(1, -1);
  if (hostname.endsWith('.')) hostname = hostname.slice(0, -1);
  if (IPV4_PATTERN.test(hostname)) return hostname;
  if (hostname === '' || hostname.length > 253) return null;
  const labels = hostname.split('.');
  if (!labels.every((label) => LABEL_PATTERN.test(label))) return null;
  // A name ending in a number is an IPv4 spelling the parser refused.
  return /[a-z_-]/.test(labels.at(-1) ?? '') ? hostname : null;
}

/**
 * Parses an allowlist rule.
 *
 * @remarks
 * Refused: an empty rule, a bare `*` or `*.` followed by a single label
 * (`*.com` would open a whole top-level domain), a wildcard on an IP
 * address, a port outside 1-65535, and anything {@link normalizeEgressHost}
 * refuses.
 *
 * @param text - The rule as written, for example `registry.npmjs.org`,
 *   `*.githubusercontent.com`, `pkgs.example.com:8443` or `[2001:db8::1]:443`.
 * @returns The rule, or null when the text is not one.
 */
export function parseEgressRule(text: string): EgressRule | null {
  let rest = text.trim().toLowerCase();
  if (rest === '' || rest.length > MAX_EGRESS_RULE_LENGTH) return null;
  let port: number | null = null;
  const portMatch = /^(.*[^:]):(\d{1,5})$/.exec(rest);
  // A bare IPv6 address also contains colons: only `[v6]:port` and
  // `name:port` carry a port.
  if (portMatch !== null && (portMatch[1]?.endsWith(']') || !portMatch[1]?.includes(':'))) {
    port = Number(portMatch[2]);
    if (port < 1 || port > 65_535) return null;
    rest = portMatch[1] ?? '';
  }
  const wildcard = rest.startsWith('*.');
  if (wildcard) rest = rest.slice(2);
  const host = normalizeEgressHost(rest);
  if (host === null) return null;
  if (wildcard && (isIpAddress(host) || !host.includes('.'))) return null;
  return { host, wildcard, port };
}

/**
 * Tells whether a normalized host is an IP address.
 *
 * @param host - A host returned by {@link normalizeEgressHost}.
 * @returns True for an IPv4 or IPv6 address.
 */
export function isIpAddress(host: string): boolean {
  return host.includes(':') || IPV4_PATTERN.test(host);
}

/**
 * Tells whether a rule allows a destination.
 *
 * @param rule - The rule.
 * @param host - Destination host, normalized ({@link normalizeEgressHost}).
 * @param port - Destination port.
 * @returns True when the host matches and the port is allowed.
 */
export function egressRuleMatches(rule: EgressRule, host: string, port: number): boolean {
  const portAllowed = rule.port === null ? EGRESS_DEFAULT_PORTS.includes(port) : rule.port === port;
  if (!portAllowed) return false;
  return rule.wildcard ? host.endsWith(`.${rule.host}`) : host === rule.host;
}

/**
 * Tells whether any rule of an allowlist allows a destination.
 *
 * @param rules - The allowlist.
 * @param host - Destination host, normalized ({@link normalizeEgressHost}).
 * @param port - Destination port.
 * @returns True when one rule matches.
 */
export function egressAllowed(rules: readonly EgressRule[], host: string, port: number): boolean {
  return rules.some((rule) => egressRuleMatches(rule, host, port));
}

/** Schema of an allowlist rule as typed in a project's settings. */
export const EgressRuleTextSchema = z
  .string()
  .trim()
  .min(1)
  .max(MAX_EGRESS_RULE_LENGTH)
  .refine(
    (text) => parseEgressRule(text) !== null,
    'Expected a host name, *.domain or an IP address, with an optional :port',
  );

/**
 * Schema of a project's egress settings, `ProjectSettings.egress`.
 *
 * @remarks
 * `allowedHosts`: rules the project adds to the installation's allowlist
 * in `restricted` mode (no effect in `open` mode). They never remove
 * anything, and a destination that resolves to a non-public address stays
 * refused unless the operator allowed its network on the proxy
 * (`ORCH_EGRESS_PRIVATE_NETWORKS`).
 */
export const ProjectEgressSchema = z.object({
  allowedHosts: z.array(EgressRuleTextSchema).max(MAX_PROJECT_EGRESS_HOSTS).default([]),
});

/** A project's egress settings, see {@link ProjectEgressSchema}. */
export type ProjectEgress = z.infer<typeof ProjectEgressSchema>;

/** Egress settings of a project that never set any. */
export const DEFAULT_PROJECT_EGRESS: Readonly<ProjectEgress> = { allowedHosts: [] };

/**
 * Path of the route the egress proxy asks for each new destination
 * (`POST`, body {@link EgressDecisionRequest}, answer {@link EgressDecision}).
 *
 * @remarks
 * Only the egress proxy may call it: it sends the credential the server
 * wrote to `ORCH_EGRESS_TOKEN_FILE` (`Authorization: Bearer`), from the
 * proxy's address (docs/protocol.md, "Network egress").
 */
export const EGRESS_DECISION_PATH = '/api/egress/decisions';

/** Schema of the body of {@link EGRESS_DECISION_PATH}. */
export const EgressDecisionRequestSchema = z.object({
  /** Address of the client connection, as the proxy's socket saw it (the sandbox). */
  address: z.string().min(1).max(64),
  /** Destination host, as the client wrote it (CONNECT target or request URL). */
  host: z.string().min(1).max(255),
  /** Destination port. */
  port: z.int().min(1).max(65_535),
});

/** Body of {@link EGRESS_DECISION_PATH}. */
export type EgressDecisionRequest = z.infer<typeof EgressDecisionRequestSchema>;

/**
 * Why the server allowed or refused a destination:
 * - `allowed`: a rule of the sandbox's allowlist matches;
 * - `open_mode`: the installation's mode is `open`, everything is allowed;
 * - `not_allowed`: no rule matches;
 * - `unknown_sandbox`: the address is not a running sandbox on the
 *   restricted network;
 * - `invalid_host`: the destination is not a host name or an IP address.
 */
export const EGRESS_DECISION_REASONS = [
  'allowed',
  'open_mode',
  'not_allowed',
  'unknown_sandbox',
  'invalid_host',
] as const;

/** Schema of the answer of {@link EGRESS_DECISION_PATH}. */
export const EgressDecisionSchema = z.object({
  allow: z.boolean(),
  reason: z.enum(EGRESS_DECISION_REASONS),
  /**
   * Seconds the proxy may reuse this answer for the same address, host and
   * port. The server answers 0: an address can belong to another sandbox
   * the next moment.
   */
  ttlSeconds: z.int().min(0).max(300),
  /**
   * The sandbox the answer is for, `<sandbox id>:<generation>`, opaque; null
   * when no sandbox was looked up (open mode, unknown address, invalid host).
   * The proxy closes a tunnel when a later answer names another sandbox.
   */
  sandbox: z.string().max(100).nullable().default(null),
});

/** Answer of {@link EGRESS_DECISION_PATH}. */
export type EgressDecision = z.infer<typeof EgressDecisionSchema>;

/**
 * IPv4 ranges that are not the public internet, as `[network, prefix]`.
 *
 * @remarks
 * Data only, so the server's outbound checks (a project's `HEAD` lookup)
 * and the egress proxy build the same `BlockList` from one list. An
 * IPv4-mapped IPv6 address (`::ffff:a.b.c.d`) is checked against these by
 * `BlockList` itself.
 */
export const NON_PUBLIC_IPV4_RANGES: readonly (readonly [string, number])[] = [
  ['0.0.0.0', 8], // "this" network
  ['10.0.0.0', 8], // private
  ['100.64.0.0', 10], // carrier-grade NAT
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local, cloud metadata endpoints
  ['172.16.0.0', 12], // private
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.0.2.0', 24], // documentation
  ['192.88.99.0', 24], // 6to4 relay anycast
  ['192.168.0.0', 16], // private
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24], // documentation
  ['203.0.113.0', 24], // documentation
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved, broadcast
];

/** IPv6 ranges that are not the public internet, as `[network, prefix]`. */
export const NON_PUBLIC_IPV6_RANGES: readonly (readonly [string, number])[] = [
  ['::', 96], // unspecified, loopback, IPv4-compatible
  ['64:ff9b::', 96], // NAT64, embeds an IPv4 address
  ['64:ff9b:1::', 48], // local-use NAT64
  ['100::', 64], // discard
  ['2001::', 23], // IETF protocol assignments, Teredo
  ['2001:db8::', 32], // documentation
  ['2002::', 16], // 6to4, embeds an IPv4 address
  ['fc00::', 7], // unique local
  ['fe80::', 10], // link-local
  ['fec0::', 10], // site-local (deprecated)
  ['ff00::', 8], // multicast
];
