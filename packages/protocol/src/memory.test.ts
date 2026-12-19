import { describe, expect, it } from 'vitest';
import {
  MemoryListQuerySchema,
  MemoryToolRequestSchema,
  PROJECT_MEMORY_SEPARATOR,
  renderProjectMemoryBlock,
  splitProjectMemory,
} from './memory.js';

const block = renderProjectMemoryBlock('auto', [
  { id: 'a', kind: 'command', text: `Run tests ${PROJECT_MEMORY_SEPARATOR} twice`, pinned: true },
]).markdown;

describe('splitProjectMemory', () => {
  it('keeps organization Markdown that quotes the separator when no block was appended', () => {
    const organization = `Example:\n\n\`\`\`html\n${PROJECT_MEMORY_SEPARATOR}\n\`\`\`\n\nMore rules.`;
    expect(splitProjectMemory(organization)).toEqual({ organization, memory: '' });
  });

  it('splits at the appended block, after a quoted separator', () => {
    const organization = `Example: ${PROJECT_MEMORY_SEPARATOR} in a sentence.`;
    expect(
      splitProjectMemory(`${organization}\n\n${PROJECT_MEMORY_SEPARATOR}\n\n${block}`),
    ).toEqual({
      organization,
      memory: block,
    });
    expect(splitProjectMemory(`${PROJECT_MEMORY_SEPARATOR}\n\n${block}`)).toEqual({
      organization: '',
      memory: block,
    });
  });

  it('never lets entry text fake the boundary', () => {
    expect(block).not.toContain(PROJECT_MEMORY_SEPARATOR);
  });
});

describe('search inputs', () => {
  it('refuse a NUL character', () => {
    expect(MemoryListQuerySchema.safeParse({ q: 'a\u0000b' }).success).toBe(false);
    expect(MemoryToolRequestSchema.safeParse({ action: 'search', query: 'a\u0000b' }).success).toBe(
      false,
    );
    expect(MemoryListQuerySchema.safeParse({ q: 'flaky redis' }).success).toBe(true);
  });
});
