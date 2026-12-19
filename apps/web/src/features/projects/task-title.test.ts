import { MAX_SESSION_TITLE_LENGTH } from '@app/protocol';
import { describe, expect, it } from 'vitest';
import { taskTitle } from './NewTaskForm';

describe('taskTitle', () => {
  it('names a task after its first non-empty line, on one line', () => {
    expect(taskTitle('\n  Inspect   the workspace \nthen list files')).toBe(
      'Inspect the workspace',
    );
    expect(taskTitle('   \n ')).toBe('');
  });

  it('cuts a long first line to the title length', () => {
    const title = taskTitle('x'.repeat(MAX_SESSION_TITLE_LENGTH + 20));
    expect(title).toHaveLength(MAX_SESSION_TITLE_LENGTH);
    expect(title.endsWith('…')).toBe(true);
  });
});
