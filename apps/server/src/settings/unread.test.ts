import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SOURCE = fileURLToPath(new URL('..', import.meta.url));

describe('the settings store', () => {
  it('is typed in the schema without running any of its code', () => {
    expect(readFileSync(join(SOURCE, 'db/schema.ts'), 'utf8')).toMatch(
      /import type \{[^}]*\} from '\.\.\/settings\/installation-settings-store\.js';/,
    );
  });
});
