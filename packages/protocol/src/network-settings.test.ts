import { describe, expect, it } from 'vitest';
import { MAX_EGRESS_RULE_LENGTH, parseEgressRule } from './egress.js';
import {
  formatEgressRule,
  MAX_ALLOWED_HOST_RULES,
  NetworkAllowedHostsSchema,
  parseAllowedHostRule,
  UpdateNetworkPolicySchema,
} from './network-settings.js';
import {
  OrganizationPolicySchema,
  projectsCanAddHosts,
  StoredOrganizationPolicySchema,
} from './organization-policies.js';

/** A normalized host name of 253 characters, the longest there is. */
const LONGEST = ['a'.repeat(63), 'b'.repeat(63), 'c'.repeat(63), 'd'.repeat(61)].join('.');

describe('formatEgressRule and parseAllowedHostRule', () => {
  it('write a rule the network settings read back, the longest included', () => {
    for (const rule of [
      { host: 'example.com', wildcard: false, port: null },
      { host: 'cdn.example.com', wildcard: true, port: 8443 },
      { host: '10.0.0.5', wildcard: false, port: 3128 },
      { host: '2001:db8::1', wildcard: false, port: 443 },
      { host: '2001:db8::1', wildcard: false, port: null },
      { host: LONGEST, wildcard: true, port: 65_535 },
    ]) {
      const text = formatEgressRule(rule);
      expect(parseAllowedHostRule(text)).toEqual(rule);
      expect(NetworkAllowedHostsSchema.safeParse({ builtIn: true, rules: [text] }).success).toBe(
        true,
      );
    }
    // Longer than a typed rule may be: only the normalized text is read.
    const longest = formatEgressRule({ host: LONGEST, wildcard: true, port: 65_535 });
    expect(longest.length).toBeGreaterThan(MAX_EGRESS_RULE_LENGTH);
    expect(parseEgressRule(longest)).toBeNull();
  });

  it('refuses what is no rule, at any length', () => {
    for (const text of [
      '',
      '*',
      '*.com',
      'https://example.com',
      `*.${LONGEST}:0`,
      `*.${LONGEST}:65536`,
      `*.${LONGEST}x:1`,
      `*.${LONGEST.toUpperCase()}:65535x`,
      `*.${LONGEST}.e:1`,
    ]) {
      expect(parseAllowedHostRule(text)).toBeNull();
    }
    expect(
      NetworkAllowedHostsSchema.safeParse({
        builtIn: true,
        rules: Array.from(
          { length: MAX_ALLOWED_HOST_RULES + 1 },
          (_, i) => `h${String(i)}.example`,
        ),
      }).success,
    ).toBe(false);
  });
});

describe('projects adding their own hosts', () => {
  it('is one choice in a request: [] forbids it, leaving the field out allows it', () => {
    expect(OrganizationPolicySchema.safeParse({ allowedExtraHosts: [] }).success).toBe(true);
    expect(OrganizationPolicySchema.safeParse({}).success).toBe(true);
    expect(
      OrganizationPolicySchema.safeParse({ allowedExtraHosts: ['*.example.com'] }).success,
    ).toBe(false);
    expect(projectsCanAddHosts({ allowedExtraHosts: [] })).toBe(false);
    expect(projectsCanAddHosts({})).toBe(true);
  });

  it('reads a stored pattern list, as a server of the previous version writes it, as allowed', () => {
    const stored = StoredOrganizationPolicySchema.parse({
      allowedExtraHosts: ['*.example.com'],
      approvalsToMerge: 1,
    });
    expect(stored).toEqual({ approvalsToMerge: 1 });
    expect(projectsCanAddHosts(stored)).toBe(true);
    expect(StoredOrganizationPolicySchema.parse({ allowedExtraHosts: [] })).toEqual({
      allowedExtraHosts: [],
    });
  });

  it('is a boolean on the network route, which takes no host list', () => {
    const update = (body: object) => UpdateNetworkPolicySchema.safeParse(body).success;
    const rules = { requireRestrictedEgress: false, allowedMcpServers: null };
    expect(update({ ...rules, allowProjectHosts: false })).toBe(true);
    expect(update({ ...rules, allowProjectHosts: true })).toBe(true);
    expect(update({ ...rules, allowedExtraHosts: [] })).toBe(false);
    expect(update(rules)).toBe(false);
  });
});
