import { describe, expect, it } from 'vitest';
import {
  applyProjectSettingsPatch,
  DEFAULT_PROJECT_SETTINGS,
  EgressDecisionSchema,
  egressAllowed,
  egressRuleMatches,
  normalizeEgressHost,
  parseEgressRule,
  ProjectSettingsPatchSchema,
  ProjectSettingsSchema,
} from './index.js';

describe('normalizeEgressHost', () => {
  it.each([
    ['Registry.NPMJS.org', 'registry.npmjs.org'],
    ['registry.npmjs.org.', 'registry.npmjs.org'],
    ['bücher.example', 'xn--bcher-kva.example'],
    ['0x7f.1', '127.0.0.1'],
    ['203.0.113.5', '203.0.113.5'],
    ['[2001:DB8::1]', '2001:db8::1'],
    ['2001:db8:0:0:0:0:0:1', '2001:db8::1'],
    ['localhost', 'localhost'],
    ['under_score.example', 'under_score.example'],
  ])('%s → %s', (input, expected) => {
    expect(normalizeEgressHost(input)).toBe(expected);
  });

  it.each([
    '',
    ' ',
    'exa mple.com',
    'example.com/path',
    'user@example.com',
    'example.com:443',
    '999.1.1.1',
    'example.123',
    '-bad.example',
    'bad-.example',
    `${'a'.repeat(64)}.example`,
    '*.example.com',
    'a%2eb.example',
  ])('refuses %j', (input) => {
    expect(normalizeEgressHost(input)).toBeNull();
  });
});

describe('parseEgressRule', () => {
  it.each([
    ['registry.npmjs.org', { host: 'registry.npmjs.org', wildcard: false, port: null }],
    [' *.GitHubUserContent.com ', { host: 'githubusercontent.com', wildcard: true, port: null }],
    ['pkgs.example.com:8443', { host: 'pkgs.example.com', wildcard: false, port: 8443 }],
    ['*.example.com:22', { host: 'example.com', wildcard: true, port: 22 }],
    ['203.0.113.5', { host: '203.0.113.5', wildcard: false, port: null }],
    ['203.0.113.5:8080', { host: '203.0.113.5', wildcard: false, port: 8080 }],
    ['[2001:db8::1]:443', { host: '2001:db8::1', wildcard: false, port: 443 }],
    ['2001:db8::1', { host: '2001:db8::1', wildcard: false, port: null }],
    ['fe80::1:80', { host: 'fe80::1:80', wildcard: false, port: null }],
    ['*.co.uk', { host: 'co.uk', wildcard: true, port: null }],
  ])('%j', (text, expected) => {
    expect(parseEgressRule(text)).toEqual(expected);
  });

  it.each([
    '',
    '*',
    '*.',
    '*.com',
    '*.203.0.113.5',
    '*.[2001:db8::1]',
    'example.com:0',
    'example.com:65536',
    'example.com:',
    'https://example.com',
    'example.com/path',
    `${'a.'.repeat(140)}example`,
  ])('refuses %j', (text) => {
    expect(parseEgressRule(text)).toBeNull();
  });
});

describe('egressRuleMatches and egressAllowed', () => {
  const rule = (text: string) => {
    const parsed = parseEgressRule(text);
    if (parsed === null) throw new Error(`invalid rule ${text}`);
    return parsed;
  };

  it('matches an exact host on ports 80 and 443 only', () => {
    const exact = rule('registry.npmjs.org');
    expect(egressRuleMatches(exact, 'registry.npmjs.org', 443)).toBe(true);
    expect(egressRuleMatches(exact, 'registry.npmjs.org', 80)).toBe(true);
    expect(egressRuleMatches(exact, 'registry.npmjs.org', 22)).toBe(false);
    expect(egressRuleMatches(exact, 'evil.registry.npmjs.org', 443)).toBe(false);
    expect(egressRuleMatches(exact, 'registry.npmjs.org.evil.example', 443)).toBe(false);
  });

  it('matches every subdomain of a wildcard, not the domain itself nor a lookalike', () => {
    const wildcard = rule('*.githubusercontent.com');
    expect(egressRuleMatches(wildcard, 'objects.githubusercontent.com', 443)).toBe(true);
    expect(egressRuleMatches(wildcard, 'a.b.githubusercontent.com', 443)).toBe(true);
    expect(egressRuleMatches(wildcard, 'githubusercontent.com', 443)).toBe(false);
    expect(egressRuleMatches(wildcard, 'evilgithubusercontent.com', 443)).toBe(false);
  });

  it('allows only the port a rule names', () => {
    const ported = rule('pkgs.example.com:8443');
    expect(egressRuleMatches(ported, 'pkgs.example.com', 8443)).toBe(true);
    expect(egressRuleMatches(ported, 'pkgs.example.com', 443)).toBe(false);
  });

  it('allows when any rule matches', () => {
    const rules = [rule('a.example'), rule('*.b.example:9000')];
    expect(egressAllowed(rules, 'a.example', 443)).toBe(true);
    expect(egressAllowed(rules, 'x.b.example', 9000)).toBe(true);
    expect(egressAllowed(rules, 'x.b.example', 443)).toBe(false);
    expect(egressAllowed([], 'a.example', 443)).toBe(false);
  });
});

describe('project egress settings', () => {
  it('default to no addition, also for a project stored before they existed', () => {
    expect(ProjectSettingsSchema.parse({}).egress).toEqual({ allowedHosts: [] });
    expect(DEFAULT_PROJECT_SETTINGS.egress).toEqual({ allowedHosts: [] });
  });

  it('are replaced whole by a patch, and kept when a patch leaves them out', () => {
    const patch = ProjectSettingsPatchSchema.parse({
      egress: { allowedHosts: [' pypi.org ', '*.example.com:8443'] },
    });
    const changed = applyProjectSettingsPatch(DEFAULT_PROJECT_SETTINGS, patch);
    expect(changed.egress.allowedHosts).toEqual(['pypi.org', '*.example.com:8443']);
    const scripts = ProjectSettingsPatchSchema.parse({ scripts: { setup: [] } });
    expect(applyProjectSettingsPatch(changed, scripts).egress).toEqual(changed.egress);
  });

  it('refuse an invalid rule and more than 100 rules', () => {
    expect(ProjectSettingsPatchSchema.safeParse({ egress: { allowedHosts: ['*'] } }).success).toBe(
      false,
    );
    const many = Array.from({ length: 101 }, (_, index) => `h${index}.example`);
    expect(ProjectSettingsPatchSchema.safeParse({ egress: { allowedHosts: many } }).success).toBe(
      false,
    );
  });
});

describe('EgressDecisionSchema', () => {
  it('bounds the time a proxy may reuse an answer', () => {
    expect(
      EgressDecisionSchema.safeParse({ allow: true, reason: 'allowed', ttlSeconds: 10 }).success,
    ).toBe(true);
    expect(
      EgressDecisionSchema.safeParse({ allow: true, reason: 'allowed', ttlSeconds: 301 }).success,
    ).toBe(false);
  });
});
