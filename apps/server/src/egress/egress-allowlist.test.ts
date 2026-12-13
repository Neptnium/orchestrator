import { readFileSync } from 'node:fs';
import { egressAllowed } from '@app/protocol';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../config/config.js';
import { DEFAULT_EGRESS_ALLOWLIST, parseEgressAllowlist, urlHostRule } from './egress-allowlist.js';
import { egressProxyEnvironment } from './egress-environment.js';
import { NoticeThrottle } from './egress.service.js';

const base = {
  ORCH_DATABASE_URL: 'postgres://x',
  ORCH_ADMIN_EMAIL: 'admin@example.com',
  ORCH_ADMIN_PASSWORD: 'long-enough',
};

describe('parseEgressAllowlist', () => {
  it('gives the default list when unset or empty', () => {
    const defaults = parseEgressAllowlist(undefined);
    expect(defaults).toHaveLength(DEFAULT_EGRESS_ALLOWLIST.length);
    expect(parseEgressAllowlist('')).toEqual(defaults);
    expect(parseEgressAllowlist(' , ')).toEqual(defaults);
    for (const host of ['registry.npmjs.org', 'pypi.org', 'github.com', 'api.anthropic.com']) {
      expect(egressAllowed(defaults, host, 443)).toBe(true);
    }
  });

  it('replaces the list, or extends it with the word default', () => {
    const replaced = parseEgressAllowlist('pkgs.example.com');
    expect(replaced).toEqual([{ host: 'pkgs.example.com', wildcard: false, port: null }]);
    const extended = parseEgressAllowlist('DEFAULT, pkgs.example.com:8443\n*.cdn.example');
    expect(extended).toHaveLength(DEFAULT_EGRESS_ALLOWLIST.length + 2);
    expect(egressAllowed(extended, 'pkgs.example.com', 8443)).toBe(true);
    expect(egressAllowed(extended, 'a.cdn.example', 443)).toBe(true);
    expect(egressAllowed(extended, 'registry.npmjs.org', 443)).toBe(true);
  });

  it('keeps a rule once', () => {
    expect(parseEgressAllowlist('a.example,A.example.,a.example:443')).toEqual([
      { host: 'a.example', wildcard: false, port: null },
      { host: 'a.example', wildcard: false, port: 443 },
    ]);
  });

  it('names every invalid entry', () => {
    expect(() => parseEgressAllowlist('ok.example,*,https://x.example')).toThrow(
      /"\*", "https:\/\/x\.example"/,
    );
  });
});

describe('urlHostRule', () => {
  it('allows the host of an http(s) URL, with its explicit port', () => {
    expect(urlHostRule('https://GitHub.com/acme/app.git')).toEqual({
      host: 'github.com',
      wildcard: false,
      port: null,
    });
    expect(urlHostRule('https://git.example.com:8443/acme/app.git')).toEqual({
      host: 'git.example.com',
      wildcard: false,
      port: 8443,
    });
    expect(urlHostRule('http://[2001:db8::1]:8080/x')).toEqual({
      host: '2001:db8::1',
      wildcard: false,
      port: 8080,
    });
  });

  it('ignores other schemes and what is not a URL', () => {
    expect(urlHostRule('ssh://git@github.com/acme/app.git')).toBeNull();
    expect(urlHostRule('not a url')).toBeNull();
  });
});

describe('egressProxyEnvironment', () => {
  it('sets both spellings and keeps loopback and the server off the proxy', () => {
    expect(egressProxyEnvironment('http://egress-proxy:3128', 'ws://server:3000')).toEqual({
      HTTP_PROXY: 'http://egress-proxy:3128',
      HTTPS_PROXY: 'http://egress-proxy:3128',
      http_proxy: 'http://egress-proxy:3128',
      https_proxy: 'http://egress-proxy:3128',
      NO_PROXY: 'localhost,127.0.0.1,::1,server',
      no_proxy: 'localhost,127.0.0.1,::1,server',
      NODE_USE_ENV_PROXY: '1',
      ORCH_RESTRICTED_EGRESS: '1',
    });
    expect(egressProxyEnvironment('http://p:1', 'ws://localhost:3000').NO_PROXY).toBe(
      'localhost,127.0.0.1,::1',
    );
  });
});

describe('NoticeThrottle', () => {
  it('lets one notice through per key and interval, and forgets the oldest key', () => {
    const throttle = new NoticeThrottle(60_000, 2);
    expect(throttle.take('a', 0)).toBe(true);
    expect(throttle.take('a', 59_999)).toBe(false);
    expect(throttle.take('a', 60_000)).toBe(true);
    expect(throttle.take('b', 60_001)).toBe(true);
    expect(throttle.take('c', 60_002)).toBe(true);
    // `a` was forgotten to keep two keys.
    expect(throttle.take('a', 60_003)).toBe(true);
    expect(throttle.take('c', 60_004)).toBe(false);
  });
});

describe('config: egress', () => {
  it('keeps direct egress by default, and the Compose files select restricted with the overlay', () => {
    const compose = (name: string) =>
      readFileSync(new URL(`../../../../deploy/compose/${name}`, import.meta.url), 'utf8');
    expect(compose('docker-compose.yml')).not.toContain('ORCH_EGRESS_MODE');
    expect(compose('restricted.yml')).toContain('ORCH_EGRESS_MODE: restricted');
    const config = loadConfig(base);
    expect(config.egress).toMatchObject({
      mode: 'open',
      proxyUrl: 'http://egress-proxy:3128',
      proxyHost: 'egress-proxy',
    });
    expect(config.egress.allowlist).toHaveLength(DEFAULT_EGRESS_ALLOWLIST.length);
    expect(config.sandbox.restrictedNetwork).toBe('orch-sandboxes-restricted');
    expect(loadConfig({ ...base, ORCH_EGRESS_MODE: '' }).egress.mode).toBe('open');
  });

  it('reads the mode, the allowlist, the proxy and the restricted network', () => {
    const config = loadConfig({
      ...base,
      ORCH_EGRESS_MODE: 'restricted',
      ORCH_EGRESS_ALLOWLIST: 'pkgs.example.com',
      ORCH_EGRESS_PROXY_URL: 'http://[fd00::3]:3128/',
      ORCH_SANDBOX_RESTRICTED_NETWORK: 'x-restricted',
      ORCH_EGRESS_TOKEN_FILE: '/var/lib/orch/egress/proxy-token',
    });
    expect(config.egress).toEqual({
      mode: 'restricted',
      allowlist: [{ host: 'pkgs.example.com', wildcard: false, port: null }],
      proxyUrl: 'http://[fd00::3]:3128',
      proxyHost: 'fd00::3',
      tokenFile: '/var/lib/orch/egress/proxy-token',
    });
    expect(config.sandbox.restrictedNetwork).toBe('x-restricted');
  });

  it('requires the proxy credential file in restricted mode', () => {
    expect(() => loadConfig({ ...base, ORCH_EGRESS_MODE: 'restricted' })).toThrow(
      /ORCH_EGRESS_TOKEN_FILE/,
    );
    expect(() =>
      loadConfig({ ...base, ORCH_EGRESS_MODE: 'restricted', ORCH_EGRESS_TOKEN_FILE: 'relative' }),
    ).toThrow(/ORCH_EGRESS_TOKEN_FILE/);
    expect(loadConfig(base).egress.tokenFile).toBeNull();
  });

  it('refuses an unknown mode, an invalid rule and a proxy URL with credentials or a path', () => {
    expect(() => loadConfig({ ...base, ORCH_EGRESS_MODE: 'closed' })).toThrow(/ORCH_EGRESS_MODE/);
    expect(() => loadConfig({ ...base, ORCH_EGRESS_ALLOWLIST: '*' })).toThrow(
      /ORCH_EGRESS_ALLOWLIST/,
    );
    for (const url of ['http://u:p@proxy:3128', 'http://proxy:3128/x', 'https://proxy:3128']) {
      expect(() => loadConfig({ ...base, ORCH_EGRESS_PROXY_URL: url })).toThrow(
        /ORCH_EGRESS_PROXY_URL/,
      );
    }
  });
});
