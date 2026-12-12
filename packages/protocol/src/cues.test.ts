import { describe, expect, it } from 'vitest';
import {
  CreateCueRequestSchema,
  CUE_KIND_LABELS,
  CueApiErrorSchema,
  CueListSchema,
  CueRunAcceptedSchema,
  CueSchema,
  isValidCueBody,
  MAX_CUES_PER_PROJECT,
  MAX_PROMPT_LENGTH,
  MAX_SCRIPT_COMMAND_LENGTH,
  UpdateCueRequestSchema,
} from './index.js';

const ID = '0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2e5f';
const PROJECT = '0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2e01';
const TS = '2026-12-12T09:00:00.000Z';

describe('cues', () => {
  const cue = {
    id: ID,
    projectId: PROJECT,
    name: 'Run checks',
    kind: 'command',
    body: 'python3 tools/gzctf.py check',
    description: null,
    createdAt: TS,
    updatedAt: TS,
  };

  it('parse as the API returns them, the description defaulting to null', () => {
    expect(CueSchema.parse(cue)).toEqual(cue);
    const { description: _description, ...older } = cue;
    expect(CueSchema.parse(older)).toEqual(cue);
    expect(
      CueListSchema.safeParse(Array.from({ length: MAX_CUES_PER_PROJECT + 1 }, () => cue)).success,
    ).toBe(false);
    expect(CUE_KIND_LABELS).toEqual({ prompt: 'Prompt', command: 'Command' });
  });

  it('are created with a name, a kind and a body', () => {
    expect(
      CreateCueRequestSchema.parse({
        name: ' Review my changes ',
        kind: 'prompt',
        body: 'Relis le diff de ta branche.',
      }),
    ).toEqual({
      name: 'Review my changes',
      kind: 'prompt',
      body: 'Relis le diff de ta branche.',
      description: null,
    });
    expect(CreateCueRequestSchema.safeParse({ name: 'x', kind: 'shell', body: 'ls' }).success).toBe(
      false,
    );
    expect(CreateCueRequestSchema.safeParse({ name: '', kind: 'prompt', body: 'x' }).success).toBe(
      false,
    );
    expect(
      CreateCueRequestSchema.safeParse({ name: 'x', kind: 'prompt', body: '  ' }).success,
    ).toBe(false);
  });

  it('bound the body by kind', () => {
    const long = 'x'.repeat(MAX_SCRIPT_COMMAND_LENGTH + 1);
    expect(
      CreateCueRequestSchema.safeParse({ name: 'x', kind: 'prompt', body: long }).success,
    ).toBe(true);
    expect(
      CreateCueRequestSchema.safeParse({ name: 'x', kind: 'command', body: long }).success,
    ).toBe(false);
    expect(
      CreateCueRequestSchema.safeParse({
        name: 'x',
        kind: 'prompt',
        body: 'x'.repeat(MAX_PROMPT_LENGTH + 1),
      }).success,
    ).toBe(false);
    expect(isValidCueBody('command', 'ls')).toBe(true);
    expect(isValidCueBody('command', '')).toBe(false);
  });

  it('are updated by the fields given, the body checked when the kind is given too', () => {
    expect(UpdateCueRequestSchema.safeParse({}).success).toBe(false);
    expect(UpdateCueRequestSchema.parse({ description: null })).toEqual({ description: null });
    expect(UpdateCueRequestSchema.parse({ name: 'Checks' })).toEqual({ name: 'Checks' });
    const long = 'x'.repeat(MAX_SCRIPT_COMMAND_LENGTH + 1);
    expect(UpdateCueRequestSchema.safeParse({ kind: 'command', body: long }).success).toBe(false);
    expect(UpdateCueRequestSchema.safeParse({ body: long }).success).toBe(true);
  });

  it('preserves shell source for command cue creation and body-only updates', () => {
    const body = 'touch report\\ ';
    expect(CreateCueRequestSchema.parse({ name: 'Run', kind: 'command', body }).body).toBe(body);
    expect(UpdateCueRequestSchema.parse({ body }).body).toBe(body);
    expect(UpdateCueRequestSchema.safeParse({ body: ' \t\n' }).success).toBe(false);
  });

  it('answer a run with the command it became, and refuse with a code', () => {
    expect(CueRunAcceptedSchema.parse({ commandId: ID, kind: 'prompt' })).toEqual({
      commandId: ID,
      kind: 'prompt',
    });
    const refused = {
      statusCode: 409,
      error: 'Conflict',
      message: 'Another command cue runs',
      code: 'script_running',
    };
    expect(CueApiErrorSchema.parse(refused)).toEqual(refused);
  });
});
