import { readFileSync } from 'node:fs';
import { egressAllowed } from '@app/protocol';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../config/config.js';
import {
  legacyEnvironmentNotices,
  REFUSED_MESSAGE,
  startUpRefusals,
} from '../config/legacy-environment.js';
import { DEFAULT_EGRESS_ALLOWLIST, parseEgressAllowlist, urlHostRule } from './egress-allowlist.js';
import { egressProxyEnvironment } from './egress-environment.js';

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
    // The allowlist left the environment (Settings › Network), so a rule that
    // is not one no longer stops the server. It is refused all the same: a
    // wildcard would defeat restricted egress. Nothing of the value is
    // applied, the built-in list stays alone (so nothing is imported), and
    // the start-up log says so as an error, naming the variable and the page.
    for (const value of ['*', 'default,*', 'default,*.com', 'example.com,*']) {
      const env = { ...base, ORCH_EGRESS_ALLOWLIST: value };
      const { allowlist } = loadConfig(env).egress;
      expect(allowlist, value).toEqual(parseEgressAllowlist(undefined));
      expect(egressAllowed(allowlist, 'example.com', 443), value).toBe(false);
      expect(legacyEnvironmentNotices(env), value).toEqual([
        {
          level: 'error',
          message: REFUSED_MESSAGE,
          fields: {
            variables: [
              {
                variable: 'ORCH_EGRESS_ALLOWLIST',
                page: 'Settings › Network › Allowed hosts',
                applies: 'the built-in list alone',
              },
            ],
          },
        },
      ]);
      // Once the Network area was imported the app decides: the variable is
      // ignored like any other that moved, with a warning.
      expect(
        legacyEnvironmentNotices(env, new Set(['network'])).map(({ level }) => level),
        value,
      ).toEqual(['warn']);
      expect(startUpRefusals(env), value).toEqual([]);
    }
    // A list that replaced the built-in one may be narrower than it: the
    // built-in list could open hosts the operator had closed. With a rule
    // that is not one, such a list still stops the start, as it always did,
    // until the Network area is imported; then it is ignored like the others.
    for (const value of ['registry.internal,*.com', 'registry.internal,not a host!']) {
      const env = { ...base, ORCH_EGRESS_ALLOWLIST: value };
      expect(startUpRefusals(env), value).toEqual([
        expect.stringMatching(
          /^ORCH_EGRESS_ALLOWLIST: expected .*Settings › Network › Allowed hosts/,
        ),
      ]);
      expect(startUpRefusals(env, new Set(['network'])), value).toEqual([]);
    }
    for (const url of ['http://u:p@proxy:3128', 'http://proxy:3128/x', 'https://proxy:3128']) {
      expect(() => loadConfig({ ...base, ORCH_EGRESS_PROXY_URL: url })).toThrow(
        /ORCH_EGRESS_PROXY_URL/,
      );
    }
  });
});
