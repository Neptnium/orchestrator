import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { describe, expect, it } from 'vitest';
import {
  EMPTY_REFUSED_VARIABLES,
  LEGACY_VARIABLE_NAMES,
  startUpRefusals,
} from './legacy-environment.js';

/*
 * What our own deployment forms hand to the server for the variables that
 * left the environment. Two rules, for an operator who set nothing:
 *
 * - the first start of this release reads what the previous release's
 *   deployment gave the server, so nothing a compose entry or a chart entry
 *   used to hide (a stale key of the secrets file or of the Secret) starts
 *   to apply at the import;
 * - a variable that is refused when empty is never passed empty.
 */

const read = (path: string): string =>
  readFileSync(new URL(`../../../../${path}`, import.meta.url), 'utf8');

/**
 * What the previous release's compose file gave the server when the .env
 * set nothing (see the file's header).
 */
const previous = parseEnv(read('apps/server/test/fixtures/legacy-compose-defaults.env')) as Record<
  string,
  string
>;

/** The `environment:` entries of a compose file: a default, or null for a name without a value. */
function composeEntries(path: string): Map<string, string | null> {
  const entries = new Map<string, string | null>();
  for (const [, name, value] of read(path).matchAll(/^ {6}([A-Z][A-Z0-9_]*):(?: (.*))?$/gm)) {
    if (name !== undefined && !entries.has(name)) entries.set(name, value ?? null);
  }
  return entries;
}

describe('the compose file, for an operator who set nothing', () => {
  const compose = composeEntries('deploy/compose/docker-compose.yml');
  const moved = [...LEGACY_VARIABLE_NAMES, 'ORCH_FAKE_AGENT_ENABLED', 'ORCH_FAKE_SPEED'].filter(
    (name) => name in previous,
  );

  it('gives the server what the previous release gave it', () => {
    expect(moved.length).toBeGreaterThan(40);
    for (const name of moved) {
      // An entry of `environment:` wins over the secrets file, with or
      // without a value: every name the previous file listed is still listed.
      expect(compose.has(name), name).toBe(true);
      const entry = compose.get(name);
      if (previous[name] === '') {
        // Nothing before, nothing now: a name without a value is absent
        // from the container when the .env does not set it.
        expect(entry, name).toBeNull();
      } else {
        expect(entry, name).toBe(`\${${name}:-${previous[name] ?? ''}}`);
      }
    }
  });

  it('never passes empty a variable that is refused when empty', () => {
    const restricted = composeEntries('deploy/compose/restricted.yml');
    for (const name of EMPTY_REFUSED_VARIABLES) {
      for (const entry of [compose.get(name), restricted.get(name)]) {
        // Not listed (the secrets file or the server's own environment sets
        // it), or listed with a default that is a value.
        if (entry === undefined) continue;
        expect(entry, name).toMatch(new RegExp(`^\\$\\{${name}:-.+\\}$`));
      }
    }
    // The allowlist is read as the built-in list when empty, as before; it
    // is listed without a value all the same.
    expect(restricted.get('ORCH_EGRESS_ALLOWLIST')).toBeNull();
    // And the previous release's environment, as a whole, starts.
    expect(startUpRefusals(previous)).toEqual([]);
  });
});

describe('the chart, for an operator who set nothing', () => {
  /** The `env` entries of a rendered snapshot, by name; null for `valueFrom`. */
  function rendered(path: string): Map<string, string | null> {
    const entries = new Map<string, string | null>();
    const lines = read(path).split('\n');
    lines.forEach((line, index) => {
      const name = /^ {12}- name: ([A-Z][A-Z0-9_]*)$/.exec(line)?.[1];
      if (name === undefined) return;
      const value = /^ {14}value: (.*)$/.exec(lines[index + 1] ?? '')?.[1];
      // A YAML scalar as the chart writes it: quoted either way, or plain.
      entries.set(name, value === undefined ? null : value.replace(/^(['"])(.*)\1$/, '$2'));
    });
    return entries;
  }
  const external = rendered('deploy/helm/tests/external.snap');
  const bundled = rendered('deploy/helm/tests/bundled.snap');

  it('still renders the entries that take precedence over the existing Secret', () => {
    // An `env` entry wins over the same key of `envFrom`. The previous chart
    // rendered these with the defaults of its values file.
    expect(read('deploy/helm/tests/bundled.snap')).toMatch(/envFrom:\n\s+- secretRef:/);
    expect(external.get('ORCH_FAKE_AGENT_ENABLED')).toBe('false');
    expect(Object.fromEntries(bundled)).toMatchObject({
      ORCH_FAKE_AGENT_ENABLED: 'false',
      ORCH_SANDBOX_PROFILE: 'standard',
      ORCH_SANDBOX_CPUS: '2',
      ORCH_SANDBOX_MEMORY_MB: '2048',
      ORCH_MAX_SANDBOXES: '5',
      ORCH_SANDBOX_ORPHAN_STOP_MINUTES: '0',
    });
  });

  it('never renders empty a variable that is refused when empty, and starts', () => {
    for (const snapshot of [external, bundled]) {
      for (const name of EMPTY_REFUSED_VARIABLES) {
        if (snapshot.has(name)) expect(snapshot.get(name), name).not.toBe('');
      }
      const env = Object.fromEntries([...snapshot].filter(([, value]) => value !== null));
      expect(startUpRefusals(env as Record<string, string>)).toEqual([]);
    }
  });
});

describe('the checks that run where the server code is not loaded', () => {
  it('name every variable that is refused when empty', () => {
    // The e2e checks the resolved compose model, and the chart test its
    // rendered snapshots; each lists the names by hand.
    expect([...EMPTY_REFUSED_VARIABLES].sort()).toEqual([
      'ORCH_MODEL_GATEWAY_ANTHROPIC_URL',
      'ORCH_MODEL_GATEWAY_ONLY',
      'ORCH_MODEL_GATEWAY_OPENAI_URL',
      'ORCH_SANDBOX_PROFILE',
      'ORCH_SESSION_TTL_HOURS',
    ]);
    for (const path of ['scripts/e2e/check-compose.mjs', 'deploy/helm/tests/test.sh']) {
      for (const name of EMPTY_REFUSED_VARIABLES)
        expect(read(path), `${path}: ${name}`).toContain(name);
    }
  });
});

describe.each([
  'deploy/compose/.env.example',
  'deploy/compose/.env.secrets.example',
  'scripts/e2e/legacy.env',
])('%s', (path) => {
  it('assigns nothing empty to a variable that is refused when empty', () => {
    const assigned = parseEnv(read(path)) as Record<string, string>;
    for (const name of EMPTY_REFUSED_VARIABLES) {
      if (name in assigned) expect(assigned[name], name).not.toBe('');
    }
    expect(startUpRefusals(assigned)).toEqual([]);
  });
});
