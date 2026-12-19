import { describe, expect, it } from 'vitest';
import {
  appendProjectMemory,
  MemoryListQuerySchema,
  MemoryToolRequestSchema,
  projectMemoryMarkers,
  renderProjectMemoryBlock,
  splitProjectMemory,
} from './memory.js';

const NONCE = '0123456789abcdef0123456789abcdef';
const { open, close } = projectMemoryMarkers(NONCE);
const block = renderProjectMemoryBlock('auto', [
  { id: 'a', kind: 'command', text: `Run tests ${open} twice ${close}`, pinned: true },
]).markdown;

describe('project memory markers', () => {
  it('round-trips organization Markdown exactly, empty or not', () => {
    for (const organization of ['', 'Be brief.', 'Rules\n\n\n']) {
      expect(splitProjectMemory(appendProjectMemory(organization, block, NONCE))).toEqual({
        organization,
        memory: block,
      });
    }
  });

  it('never splits organization Markdown that was saved with marker text in it', () => {
    const quoted = [
      'Example:\n\n```html\n<!-- project memory -->\n```\n\nMore rules.',
      // A complete block with a nonce, written by hand, is still organization text…
      `Rules\n\n${open}\n\n${block}`,
      // …and so is one whose closing marker names another nonce.
      `Rules\n\n${open}\n\n${block}\n\n${projectMemoryMarkers('f'.repeat(32)).close}`,
      `Rules\n\n${close}`,
    ];
    for (const organization of quoted) {
      expect(splitProjectMemory(organization)).toEqual({ organization, memory: '' });
    }
  });

  it('keeps organization text that quotes markers whole when a block is appended', () => {
    const organization = `Quote: ${open} and ${close}.`;
    expect(splitProjectMemory(appendProjectMemory(organization, block, NONCE))).toEqual({
      organization,
      memory: block,
    });
  });

  it('never lets entry text contain a marker', () => {
    expect(block).not.toContain(open);
    expect(block).not.toContain(close);
  });

  it('refuses a nonce that is not 32 lower-case hex characters', () => {
    expect(() => projectMemoryMarkers('nonce')).toThrow();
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
