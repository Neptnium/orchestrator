import { describe, expect, it } from 'vitest';
import { formatCardAge, shortBranchName } from './board-format';

describe('board formats', () => {
  const now = Date.UTC(2026, 11, 10, 22, 0, 0);

  it('writes the last activity as V2Board.html does', () => {
    expect(formatCardAge(new Date(now - 20_000).toISOString(), now)).toBe('just now');
    expect(formatCardAge(new Date(now - 4 * 60_000).toISOString(), now)).toBe('4m ago');
    expect(formatCardAge(new Date(now - 61 * 60_000).toISOString(), now)).toBe('1h ago');
    expect(formatCardAge('not a date', now)).toBe('');
  });

  it('shortens worker branches of the project prefix only', () => {
    expect(shortBranchName('ao/elf-run/root', 'ao')).toBe('elf-run');
    expect(shortBranchName('ao/elf-run/root', null)).toBe('ao/elf-run/root');
    expect(shortBranchName('orch/elf-run/root', 'ao')).toBe('orch/elf-run/root');
    expect(shortBranchName('ao/a/b/root', 'ao')).toBe('ao/a/b/root');
    expect(shortBranchName('ao//root', 'ao')).toBe('ao//root');
    expect(shortBranchName('feature/login', 'ao')).toBe('feature/login');
  });
});
