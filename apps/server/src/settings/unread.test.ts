import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SOURCE = fileURLToPath(new URL('..', import.meta.url));

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return entry.name.endsWith('.ts') && !entry.name.includes('.test.') ? [path] : [];
  });
}

/** Every import of the settings module from outside it, as `file -> specifier`. */
function importsOfSettings(): string[] {
  return sourceFiles(SOURCE)
    .filter((file) => !relative(SOURCE, file).startsWith('settings/'))
    .flatMap((file) =>
      [...readFileSync(file, 'utf8').matchAll(/from\s+'((?:\.\.?\/)+settings\/[^']+)'/g)].map(
        (match) => `${relative(SOURCE, file)} -> ${match[1] ?? ''}`,
      ),
    )
    .sort();
}

describe('the settings store', () => {
  // The store is filled at start-up and read by nobody: every reader still
  // gets its value from the configuration, so this change alters no
  // behaviour. A change that moves an area's readers to the store lists its
  // imports here and sets `servedFromStore` in the area's file.
  it('is only filled at start-up and typed in the schema: no reader yet', () => {
    expect(importsOfSettings()).toEqual([
      'data-lifecycle/installation-data.ts -> ../settings/areas/data.js',
      'data-lifecycle/installation-data.ts -> ../settings/installation-settings-store.js',
      'db/schema.ts -> ../settings/installation-settings-store.js',
      'egress/installation-egress-rules.ts -> ../settings/installation-settings-store.js',
      'egress/network-settings.controller.ts -> ../settings/areas/network.js',
      'egress/network-settings.controller.ts -> ../settings/installation-settings-store.js',
      'server.ts -> ./settings/environment-import.js',
    ]);
  });

  it('is typed in the schema without running any of its code', () => {
    expect(readFileSync(join(SOURCE, 'db/schema.ts'), 'utf8')).toMatch(
      /import type \{[^}]*\} from '\.\.\/settings\/installation-settings-store\.js';/,
    );
  });
});
