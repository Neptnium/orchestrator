import { BadRequestException } from '@nestjs/common';
import { AgentModelSchema } from '@app/protocol';
import { describe, expect, it } from 'vitest';
import { requireAgentOptions } from './agent-options.js';

/*
 * What the server accepts of a new session's agent options when the catalog
 * says nothing of the model's options: the driver's table, except for a
 * model whose auto-compact window is Claude Code's own.
 */
describe('agent options of a model the catalog lists without its options', () => {
  // As a vendor's API lists them for an API-key account.
  const catalog = [
    AgentModelSchema.parse({ id: 'claude-opus-4-8', label: 'Claude Opus 4.8', isDefault: true }),
    AgentModelSchema.parse({ id: 'claude-haiku-4-5-20251001', label: 'Claude Haiku 4.5' }),
    AgentModelSchema.parse({ id: 'claude-opus-4-5-20251101', label: 'Claude Opus 4.5' }),
  ];
  const window = { autoCompactWindow: '500k' as const };

  it('refuses a window for Haiku and Opus 4.5, whose window is fixed', () => {
    for (const [model, label] of [
      ['claude-haiku-4-5-20251001', 'Claude Haiku 4.5'],
      ['claude-opus-4-5-20251101', 'Claude Opus 4.5'],
    ] as const) {
      const create = () => requireAgentOptions('claude-code', catalog, model, window);
      expect(create).toThrow(BadRequestException);
      expect(create).toThrow(`${label} does not take auto-compact window 500k`);
    }
  });

  it('accepts what is not known: the window of another model, fast mode and Ultracode', () => {
    expect(requireAgentOptions('claude-code', catalog, 'claude-opus-4-8', window)).toEqual(window);
    // The default model, by a null choice.
    expect(requireAgentOptions('claude-code', catalog, null, window)).toEqual(window);
    // Not read yet for Haiku: offered, and the started agent settles it.
    const switches = { fastMode: true, ultracode: true };
    expect(
      requireAgentOptions('claude-code', catalog, 'claude-haiku-4-5-20251001', switches),
    ).toEqual(switches);
  });

  it('leaves a model the catalog does not list to the runner, which drops the window with a note', () => {
    expect(requireAgentOptions('claude-code', catalog, 'claude-haiku-9', window)).toEqual(window);
  });
});
