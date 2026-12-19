import {
  appendContextBlock,
  appendProjectMemory,
  renderContextBlock,
  renderProjectMemoryBlock,
} from '@app/protocol';
import { describe, expect, it } from 'vitest';
import { agentInstructionsMarkdown } from '../session/agent-instructions.js';

const context = renderContextBlock([
  {
    id: '00000000-0000-4000-8000-000000000001',
    title: 'Runbook',
    tags: ['ops'],
    alwaysInclude: true,
    body: 'Restart with make up.',
  },
])!.markdown;
const memory = renderProjectMemoryBlock('auto', []).markdown;

describe('agent instructions with organization context', () => {
  it('renders organization rules, then context, then memory, each as its own section', () => {
    const custom = appendProjectMemory(
      appendContextBlock('Be brief.', context, '1'.repeat(32)),
      memory,
      '2'.repeat(32),
    );
    const markdown = agentInstructionsMarkdown('worker', custom, false);
    const organization = markdown.indexOf('## Organization instructions\n\nBe brief.');
    const contextAt = markdown.indexOf('## Organization context');
    const memoryAt = markdown.indexOf('## Project memory');
    expect(organization).toBeGreaterThan(0);
    expect(contextAt).toBeGreaterThan(organization);
    expect(memoryAt).toBeGreaterThan(contextAt);
    expect(markdown).not.toContain('<!-- organization context');
    expect(markdown).not.toContain('<!-- project memory');
  });

  it('renders context without organization rules or memory', () => {
    const markdown = agentInstructionsMarkdown(
      'worker',
      appendContextBlock('', context, '3'.repeat(32)),
      false,
    );
    expect(markdown).not.toContain('## Organization instructions');
    expect(markdown.trimEnd().endsWith('</organization-context>')).toBe(true);
  });
});
