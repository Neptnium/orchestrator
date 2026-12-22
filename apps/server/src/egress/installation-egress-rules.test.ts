import { type EgressRule, egressAllowed } from '@app/protocol';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../config/config.js';
import { networkArea } from '../settings/areas/network.js';
import type { StoredInstallationSetting } from '../settings/installation-settings-store.js';
import { DEFAULT_EGRESS_ALLOWLIST, parseEgressAllowlist } from './egress-allowlist.js';
import { allowedHostRules, storeDecidesAllowedHosts } from './installation-egress-rules.js';

const base = {
  ORCH_DATABASE_URL: 'postgres://x',
  ORCH_ADMIN_EMAIL: 'admin@example.com',
  ORCH_ADMIN_PASSWORD: 'long-enough',
};

function keys(rules: readonly EgressRule[]): string[] {
  return rules
    .map((rule) => `${rule.wildcard ? '*.' : ''}${rule.host}|${String(rule.port)}`)
    .sort();
}

describe('allowedHostRules', () => {
  // An existing installation: the import turns ORCH_EGRESS_ALLOWLIST into
  // `{ builtIn, rules }`; the egress decision expands it back. The rule set
  // must be the one the server ran with, for every way to write the variable.
  it.each([
    ['unset', undefined],
    ['empty', ''],
    ['the word default', 'default'],
    ['the default list and additions', 'DEFAULT, pkgs.example.com:8443\n*.cdn.example'],
    ['a replacement list', 'pkgs.example.com,10.0.0.5:3128'],
    [
      'every built-in host written out, and one more',
      [...DEFAULT_EGRESS_ALLOWLIST, 'x.example'].join(','),
    ],
    ['most built-in hosts written out', DEFAULT_EGRESS_ALLOWLIST.slice(1).join(' ')],
    ['a built-in host with another port', 'default,github.com:22'],
  ])('gives the rules of an imported allowlist (%s)', (_name, text) => {
    const config = loadConfig({
      ...base,
      ...(text === undefined ? {} : { ORCH_EGRESS_ALLOWLIST: text }),
    });
    const imported = networkArea.fromConfig(config)['network.allowedHosts'];
    const rules = allowedHostRules(imported);
    expect(keys(rules)).toEqual(keys(parseEgressAllowlist(text)));
    for (const [host, port] of [
      ['registry.npmjs.org', 443],
      ['github.com', 22],
      ['pkgs.example.com', 8443],
      ['a.cdn.example', 443],
      ['10.0.0.5', 3128],
      ['other.example', 443],
    ] as const) {
      expect(egressAllowed(rules, host, port)).toBe(
        egressAllowed(config.egress.allowlist, host, port),
      );
    }
  });

  it('leaves the built-in list out when it is switched off, and keeps a rule once', () => {
    expect(allowedHostRules({ builtIn: false, rules: [] })).toEqual([]);
    const rule = { host: 'github.com', wildcard: false, port: null };
    expect(allowedHostRules({ builtIn: true, rules: [rule] })).toHaveLength(
      DEFAULT_EGRESS_ALLOWLIST.length,
    );
    expect(allowedHostRules({ builtIn: false, rules: [rule, rule] })).toEqual([rule]);
  });
});

describe('storeDecidesAllowedHosts', () => {
  const row = (source: StoredInstallationSetting['source']) => ({
    stored: new Map([
      [
        'network.allowedHosts' as const,
        { value: null, source, updatedAt: new Date(0), updatedBy: null },
      ],
    ]),
  });

  it('lets the environment decide until the import ran', () => {
    expect(storeDecidesAllowedHosts({ stored: new Map() }, new Set())).toBe(false);
    expect(storeDecidesAllowedHosts(row('environment'), new Set(['data']))).toBe(false);
  });

  it('lets the store decide once the area is imported, or the value saved or imported', () => {
    expect(storeDecidesAllowedHosts({ stored: new Map() }, new Set(['network']))).toBe(true);
    expect(storeDecidesAllowedHosts(row('environment'), new Set(['network']))).toBe(true);
    expect(storeDecidesAllowedHosts(row('user'), new Set())).toBe(true);
    expect(storeDecidesAllowedHosts(row('imported'), new Set())).toBe(true);
  });
});
