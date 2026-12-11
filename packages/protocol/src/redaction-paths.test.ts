import { describe, expect, it } from 'vitest';
import { parseEventPayload, SecretRedactor } from './index.js';

describe('workspace paths holding a known secret (review of PR 16)', () => {
  const SECRET = 'tok-ABCDEFGH12345678';
  const changed = {
    turnId: 't1',
    files: [
      { path: 'src/a.ts', change: 'modified', previousPath: null, added: 1, removed: 0 },
      { path: `leak/${SECRET}.txt`, change: 'added', previousPath: null, added: 5, removed: 0 },
      {
        path: 'src/b.ts',
        change: 'renamed',
        previousPath: `old-${SECRET}.ts`,
        added: 0,
        removed: 2,
      },
      { path: 'src/c.ts', change: 'deleted', previousPath: null, added: 0, removed: 3 },
    ],
    totalFiles: 4,
    linesAdded: 6,
    linesRemoved: 5,
  };

  it('are left out of files.changed, with the totals kept, and the event stays valid', () => {
    const redactor = new SecretRedactor();
    redactor.add(SECRET);
    const payload = parseEventPayload('files.changed', changed);
    const redacted = redactor.redactEventPayload('files.changed', payload);
    expect(JSON.stringify(redacted)).not.toContain(SECRET);
    expect(redacted).toEqual({
      ...changed,
      files: [changed.files[0], changed.files[3]],
    });
    expect(parseEventPayload('files.changed', redacted)).toEqual(redacted);
    expect(payload.files).toHaveLength(4);
  });

  it('keep every entry when no path holds a secret', () => {
    const redactor = new SecretRedactor();
    redactor.add('something-else-entirely');
    const payload = parseEventPayload('files.changed', changed);
    expect(redactor.redactEventPayload('files.changed', payload)).toEqual(payload);
  });
});
