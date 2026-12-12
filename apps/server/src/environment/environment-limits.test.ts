import { MAX_ENV_TOTAL_LENGTH, MAX_ENV_VARIABLES } from '@app/protocol';
import { describe, expect, it } from 'vitest';
import { environmentLimitProblem } from './environment.service.js';

const variables = (count: number, length = 1) =>
  Array.from({ length: count }, (_, index) => ({ name: `V${String(index)}`, length }));

describe('environmentLimitProblem', () => {
  it('accepts up to the variable limit, replacements included', () => {
    expect(environmentLimitProblem(variables(MAX_ENV_VARIABLES - 1), variables(1))).toBeNull();
    // Replacing an existing variable does not add one.
    expect(
      environmentLimitProblem(variables(MAX_ENV_VARIABLES), [{ name: 'V0', length: 5 }]),
    ).toBeNull();
  });

  it('refuses one variable too many', () => {
    expect(
      environmentLimitProblem(variables(MAX_ENV_VARIABLES), [{ name: 'NEW', length: 1 }]),
    ).toBe(`A project holds at most ${String(MAX_ENV_VARIABLES)} variables`);
  });

  it('counts names and values against the total, after replacements', () => {
    const big = MAX_ENV_TOTAL_LENGTH - 'A'.length - 'B'.length - 10;
    expect(
      environmentLimitProblem([{ name: 'A', length: big }], [{ name: 'B', length: 10 }]),
    ).toBeNull();
    expect(
      environmentLimitProblem([{ name: 'A', length: big }], [{ name: 'B', length: 11 }]),
    ).toMatch(/add up to/);
    // A replaced value no longer counts.
    expect(
      environmentLimitProblem([{ name: 'A', length: big }], [{ name: 'A', length: big + 10 }]),
    ).toBeNull();
  });
});
