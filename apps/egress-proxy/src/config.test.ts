import { describe, expect, it } from 'vitest';
import { connectableAddresses, parsePrivateNetworks } from './addresses.js';
import { loadProxyConfig } from './config.js';

describe('connectableAddresses', () => {
  it('accepts public addresses and refuses every non-public range by default', () => {
    const canConnect = connectableAddresses(parsePrivateNetworks(undefined));
    for (const address of ['93.184.215.14', '2606:4700::6810:84e5']) {
      expect(canConnect(address), address).toBe(true);
    }
    for (const address of [
      '127.0.0.1',
      '10.0.0.5',
      '172.18.0.2',
      '192.168.1.1',
      '169.254.169.254',
      '100.64.0.1',
      '0.0.0.0',
      '::1',
      'fd00::1',
      'fe80::1',
      '::ffff:127.0.0.1',
      '::ffff:169.254.169.254',
      'not-an-address',
    ]) {
      expect(canConnect(address), address).toBe(false);
    }
  });

  it("accepts the operator's private networks, and only those", () => {
    const canConnect = connectableAddresses(
      parsePrivateNetworks('10.1.0.0/16, 192.168.5.7 fd12::/16'),
    );
    expect(canConnect('10.1.2.3')).toBe(true);
    expect(canConnect('192.168.5.7')).toBe(true);
    expect(canConnect('fd12::9')).toBe(true);
    expect(canConnect('10.2.0.1')).toBe(false);
    expect(canConnect('192.168.5.8')).toBe(false);
    expect(canConnect('169.254.169.254')).toBe(false);
  });

  it('names an invalid private network', () => {
    expect(() => parsePrivateNetworks('10.0.0.0/8,10.0.0.0/33')).toThrow('"10.0.0.0/33"');
    expect(() => parsePrivateNetworks('lan')).toThrow('"lan"');
  });
});

describe('loadProxyConfig', () => {
  it('has defaults for compose', () => {
    const config = loadProxyConfig({});
    expect(config).toMatchObject({
      listenHost: '0.0.0.0',
      port: 3128,
      decisionUrl: 'http://server:3000/api/egress/decisions',
      tokenFile: '/var/lib/orch/egress/proxy-token',
      logLevel: 'info',
    });
  });

  it('reads every variable, an empty one counting as unset', () => {
    const config = loadProxyConfig({
      ORCH_EGRESS_PROXY_PORT: '8888',
      ORCH_EGRESS_PROXY_LISTEN_HOST: '',
      ORCH_EGRESS_SERVER_URL: 'http://orch-server:3001/',
      ORCH_EGRESS_PRIVATE_NETWORKS: '10.0.0.0/8',
      ORCH_LOG_LEVEL: 'debug',
    });
    expect(config).toMatchObject({
      listenHost: '0.0.0.0',
      port: 8888,
      decisionUrl: 'http://orch-server:3001/api/egress/decisions',
      logLevel: 'debug',
    });
    expect(config.privateNetworks.check('10.9.9.9', 'ipv4')).toBe(true);
  });

  it('names the invalid variable', () => {
    expect(() => loadProxyConfig({ ORCH_EGRESS_PROXY_PORT: 'x' })).toThrow(
      'ORCH_EGRESS_PROXY_PORT',
    );
    expect(() => loadProxyConfig({ ORCH_EGRESS_SERVER_URL: 'ftp://s' })).toThrow(
      'ORCH_EGRESS_SERVER_URL',
    );
    expect(() => loadProxyConfig({ ORCH_EGRESS_PRIVATE_NETWORKS: 'lan' })).toThrow(
      'ORCH_EGRESS_PRIVATE_NETWORKS',
    );
    expect(() => loadProxyConfig({ ORCH_LOG_LEVEL: 'loud' })).toThrow('ORCH_LOG_LEVEL');
  });
});
