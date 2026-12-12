import { describe, expect, it } from 'vitest';
import { PASTED_ENV } from '../../../test/fixtures/v2/project-settings/data.ts';
import {
  newNameProblem,
  readPaste,
  reservedReason,
  valueNote,
  valueProblem,
} from './environment-form';

describe('environment checks', () => {
  it('refuses reserved names with the reason', () => {
    expect(newNameProblem('orch_secret', new Set())).toBe(
      "Names starting with ORCH_ are reserved for the product's own variables.",
    );
    expect(newNameProblem('GITHUB_TOKEN', new Set())).toBe(reservedReason('GITHUB_TOKEN'));
    expect(reservedReason('GITHUB_TOKEN')).toContain('credential');
    expect(newNameProblem('path', new Set())).toBe(
      'PATH is set by the sandbox; a project variable cannot change it.',
    );
  });

  it('checks the shape, the length and duplicates of a new name', () => {
    expect(newNameProblem('', new Set())).toBe('Enter a name');
    expect(newNameProblem('1ST', new Set())).toBe(
      'Use letters, digits and "_", not starting with a digit',
    );
    expect(newNameProblem('A'.repeat(129), new Set())).toBe('At most 128 characters');
    expect(newNameProblem('GZCTF_URL', new Set(['GZCTF_URL']))).toBe(
      'GZCTF_URL already exists: use Replace on its row.',
    );
    expect(newNameProblem('GZCTF_URL', new Set())).toBeNull();
  });

  it('checks a value without ever quoting it', () => {
    const value = `secret-${'x'.repeat(40_000)}`;
    const problem = valueProblem(value);
    expect(problem).toBe('At most 32,768 characters');
    expect(problem).not.toContain('secret');
    expect(valueProblem('ok-value')).toBeNull();
  });

  it('warns about values too short to be redacted, and explains an empty one', () => {
    expect(valueNote('abc')?.tone).toBe('warning');
    expect(valueNote('abc')?.text).not.toContain('abc');
    expect(valueNote('')?.tone).toBe('note');
    expect(valueNote('long-enough-value')).toBeNull();
  });

  it('sums up a paste by names and line numbers, never with a value', () => {
    const { variables, summary } = readPaste(PASTED_ENV, new Set(['GZCTF_URL']));
    expect(variables.map((variable) => variable.name)).toEqual([
      'GZCTF_URL',
      'GZCTF_TOKEN',
      'SHORT',
    ]);
    expect(summary.names).toEqual(['GZCTF_URL', 'GZCTF_TOKEN', 'SHORT']);
    expect(summary.replaced).toEqual(['GZCTF_URL']);
    expect(summary.short).toEqual(['SHORT']);
    expect(summary.skipped.map((skipped) => skipped.line)).toEqual([4, 5]);
    const text = JSON.stringify(summary);
    for (const value of ['http://localhost:8080', 'sk-paste-0123456789', 'never-allowed', 'abc']) {
      expect(text).not.toContain(value);
    }
  });

  it('refuses a paste that would pass the variable limit', () => {
    const existing = new Set(Array.from({ length: 99 }, (_, index) => `V${String(index)}`));
    const { summary } = readPaste('A=1\nB=2', existing);
    expect(summary.total).toBe(101);
    expect(summary.overLimit).toBe(true);
  });
});
