import { readFileSync } from 'node:fs';
import { INSTALLATION_SETTING_KEYS, installationSettingDefinition } from '@app/protocol';
import { describe, expect, it } from 'vitest';
import { CONFIG_VARIABLE_NAMES } from './config.js';
import { LEGACY_VARIABLE_NAMES, legacyVariableKind } from './legacy-environment.js';

/*
 * The example files and the documentation of the environment are written by
 * hand. These tests keep them in step with the code: what an operator reads
 * is what the server reads.
 */

const read = (path: string): string =>
  readFileSync(new URL(`../../../../${path}`, import.meta.url), 'utf8');

function section(document: string, heading: string): string {
  const start = document.indexOf(`\n${heading}\n`);
  expect(start, heading).toBeGreaterThan(-1);
  const end = document.indexOf('\n## ', start + 1);
  return document.slice(start, end === -1 ? undefined : end);
}

const reference = section(read('docs/install.md'), '## Environment reference');
const cleanup = section(read('docs/upgrade.md'), '## Environment cleanup');

/** The settings an administrator changes in the app, by the variable each one replaced. */
const settingPages = new Map(
  INSTALLATION_SETTING_KEYS.map((key) => {
    const definition = installationSettingDefinition(key);
    return [definition.legacyVariable, definition.page] as const;
  }),
);

/** Names of the variables an example file assigns, active or commented out. */
function assigned(example: string): string[] {
  return [...example.matchAll(/^(?:# )?([A-Z][A-Z0-9_]*)=/gm)].map(([, name]) => name ?? '');
}

describe.each(['deploy/compose/.env.example', 'deploy/compose/.env.secrets.example'])(
  '%s',
  (path) => {
    const example = read(path);
    const names = assigned(example);

    it('holds hosting variables only, each one described in the install guide', () => {
      expect(names.length).toBeGreaterThan(0);
      expect(new Set(names).size).toBe(names.length);
      for (const name of names) {
        expect(LEGACY_VARIABLE_NAMES as string[], name).not.toContain(name);
        expect(settingPages.has(name), `${name} is a setting`).toBe(false);
        expect(name).not.toMatch(/^ORCH_FAKE_/);
        expect(reference, name).toContain(`\`${name}\``);
      }
    });

    it('says little: two short comment lines above a variable at most', () => {
      const lines = example.split('\n');
      expect(lines.filter((line) => line.length > 80)).toEqual([]);
      let comments = 0;
      for (const line of lines) {
        if (/^(?:# )?[A-Z][A-Z0-9_]*=/.test(line)) {
          expect(comments, line).toBeLessThanOrEqual(2);
          comments = 0;
        } else if (line.startsWith('#') && !line.startsWith('# ---')) {
          comments += 1;
        } else {
          comments = 0;
        }
      }
    });
  },
);

describe('the example env file', () => {
  it('stays short', () => {
    const example = read('deploy/compose/.env.example');
    expect(assigned(example).length).toBeLessThanOrEqual(40);
    expect(example.split('\n').length).toBeLessThanOrEqual(100);
  });
});

describe('the environment reference of the install guide', () => {
  /** Still read, but leaving or already superseded: described where they are explained. */
  const elsewhere = [
    'ORCH_EVENT_BUS',
    'ORCH_BLOB_STORE',
    'ORCH_ORCHESTRATOR_PROMPT_RUNNER_IMAGES',
    'ORCH_GIT_HOST',
    'ORCH_GITHUB_APP_ID',
    'ORCH_GITHUB_APP_PRIVATE_KEY',
    'ORCH_GITHUB_APP_PRIVATE_KEY_FILE',
    'ORCH_GITHUB_API_URL',
    'ORCH_GITHUB_HOST',
    'ORCH_GITHUB_WEBHOOK_SECRET',
    'CLAUDE_CODE_OAUTH_TOKEN',
    'ANTHROPIC_API_KEY',
    'OPENAI_API_KEY',
  ];

  it('describes every variable the server reads for hosting', () => {
    const other = ['docs/upgrade.md', 'docs/github.md', 'docs/real-agents.md'].map(read).join('\n');
    for (const name of CONFIG_VARIABLE_NAMES) {
      if (settingPages.has(name)) continue;
      if (elsewhere.includes(name)) expect(other, name).toContain(name);
      else expect(reference, name).toContain(`\`${name}`);
    }
    // The list above only excuses variables the server does read.
    expect(elsewhere.filter((name) => !CONFIG_VARIABLE_NAMES.includes(name))).toEqual([]);
  });

  it('describes no variable that left the environment', () => {
    for (const name of LEGACY_VARIABLE_NAMES) expect(reference, name).not.toContain(`\`${name}\``);
  });
});

describe('the table of the upgrade guide', () => {
  it('has one row for each variable that left the environment, saying where it went', () => {
    const rows = new Map(
      [...cleanup.matchAll(/^\| `([A-Z0-9_]+)`\s*\| ([^|]+)\| ([^|]+)\|$/gm)].map(
        ([, name, now, where]) => [name, { now: now?.trim(), where: where?.trim() }] as const,
      ),
    );
    expect([...rows.keys()].sort()).toEqual([...LEGACY_VARIABLE_NAMES].sort());
    for (const name of LEGACY_VARIABLE_NAMES) {
      if (legacyVariableKind(name) === 'constant') {
        expect(rows.get(name)?.now, name).toBe('Built in');
      } else {
        expect(rows.get(name), name).toEqual({
          now: 'Setting',
          where: `Settings › ${settingPages.get(name) ?? ''}`,
        });
      }
    }
  });
});
