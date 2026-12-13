import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { SOCKET_PROXY_ALLOW_FLAGS, SOCKET_PROXY_BASE_FLAGS } from './socket-proxy-flags.js';

const ID = '0b8f6c1e-5d2a-4c3b-9e7f-1a2b3c4d5e6f';
const SBX = `orch-sbx-${ID}`;
const HOME = `orch-home-${ID}`;

// Mirrors socket-proxy 1.14.0: patterns are anchored, matched on the path only.
function allowed(method: string, path: string): boolean {
  return SOCKET_PROXY_ALLOW_FLAGS.some((flag) => {
    const match = /^-allow([A-Z]+)=(.*)$/.exec(flag);
    if (match === null) throw new Error(`bad flag ${flag}`);
    return match[1] === method && new RegExp(`^(?:${match[2]!})$`).test(path);
  });
}

describe('socket proxy allowlist', () => {
  it.each([
    ['GET', '/_ping'],
    ['HEAD', '/_ping'],
    ['HEAD', `/containers/${SBX}/archive`],
    ['GET', '/images/registry.example.com:5000/org/base:current/json'],
    ['POST', '/images/create'],
    ['POST', '/build'],
    ['GET', '/version'],
    ['GET', '/v1.47/version'],
    ['GET', '/v1.47/info'],
    ['GET', '/containers/json'],
    ['GET', `/containers/${SBX}/json`],
    ['GET', `/v1.51/containers/${SBX}/json`],
    ['POST', '/containers/create'],
    ['POST', `/containers/${SBX}/start`],
    ['POST', `/containers/${SBX}/stop`],
    ['POST', `/v1.47/containers/${SBX}/update`],
    ['DELETE', `/containers/${SBX}`],
    ['POST', '/volumes/create'],
    ['GET', `/volumes/${SBX}-data`],
    ['DELETE', `/volumes/${SBX}-data`],
    ['GET', `/volumes/${HOME}`],
    ['DELETE', `/v1.47/volumes/${HOME}`],
    ['GET', '/networks/orchestrator-sandboxes-restricted'],
    ['GET', '/v1.52/networks/orch-e2e-0a1b_sandboxes-restricted'],
  ])('allows %s %s', (method, path) => {
    expect(allowed(method, path)).toBe(true);
  });

  it.each([
    ['POST', `/containers/${SBX}/exec`],
    ['POST', `/v1.47/containers/${SBX}/exec`],
    ['POST', '/exec/abc/start'],
    ['POST', `/containers/${SBX}/attach`],
    ['GET', `/containers/${SBX}/attach/ws`],
    ['GET', `/containers/${SBX}/logs`],
    ['GET', `/containers/${SBX}/archive`],
    ['PUT', `/containers/${SBX}/archive`],
    ['POST', `/containers/${SBX}/kill`],
    ['POST', `/containers/${SBX}/restart`],
    ['POST', `/containers/${SBX}/start/../exec`],
    ['GET', `/containers/${SBX}/../postgres/json`],
    ['GET', '/containers/postgres/json'],
    ['POST', '/containers/postgres/stop'],
    ['POST', '/containers/postgres/update'],
    ['DELETE', '/containers/postgres'],
    ['DELETE', `/containers/${SBX}x`],
    ['DELETE', '/volumes/postgres-data'],
    ['DELETE', `/volumes/${SBX}`],
    ['DELETE', `/volumes/${HOME}-data`],
    ['DELETE', `/volumes/${HOME}/../postgres-data`],
    ['DELETE', '/volumes/orch-home-postgres'],
    ['POST', `/volumes/${HOME}`],
    ['DELETE', '/images/base'],
    ['POST', '/images/load'],
    ['GET', '/images/base/get'],
    ['GET', '/images/../containers/postgres/json'],
    ['HEAD', '/containers/postgres/archive'],
    ['GET', '/events'],
    ['GET', '/networks'],
    ['POST', '/networks/create'],
    ['DELETE', '/networks/orchestrator-sandboxes-restricted'],
    ['POST', '/networks/orchestrator-sandboxes-restricted/connect'],
    ['GET', '/networks/orchestrator-sandboxes-restricted/../x'],
    ['POST', '/info'],
    ['POST', '/containers/prune'],
    ['GET', '/version/extra'],
    ['GET', '/_pingx'],
  ])('denies %s %s', (method, path) => {
    expect(allowed(method, path)).toBe(false);
  });

  it('runs the compose stack with exactly these flags', () => {
    const compose = readFileSync(
      new URL('../../../../deploy/compose/docker-compose.yml', import.meta.url),
      'utf8',
    );
    for (const flag of SOCKET_PROXY_BASE_FLAGS) {
      expect(compose, flag).toContain(`- '${flag}'`);
    }
    // And allows nothing the provider does not list.
    const allowed = [
      ...compose.matchAll(/^\s*- '(-allow(?:GET|HEAD|POST|PUT|DELETE)=[^']*)'$/gm),
    ].map((match) => match[1]);
    expect(allowed.length).toBeGreaterThan(0);
    expect(allowed.filter((flag) => !SOCKET_PROXY_ALLOW_FLAGS.includes(flag ?? ''))).toEqual([]);
  });

  it('lists every flag verbatim in docs/docker.md', () => {
    const doc = readFileSync(new URL('../../../../docs/docker.md', import.meta.url), 'utf8');
    for (const flag of SOCKET_PROXY_BASE_FLAGS) {
      expect(doc).toContain(`- '${flag}'`);
    }
  });
});
