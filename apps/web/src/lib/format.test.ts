import { describe, expect, it } from 'vitest';
import { countLines, describeTerminal, formatRelativeTime, formatToolInput } from './format';
import type { TerminalItem } from './timeline';

const NOW = Date.parse('2026-12-10T22:00:00.000Z');

describe('formatRelativeTime', () => {
  it('formats past times in the largest whole unit', () => {
    expect(formatRelativeTime('2026-12-10T21:59:30.000Z', NOW)).toBe('just now');
    expect(formatRelativeTime('2026-12-10T21:55:00.000Z', NOW)).toBe('5 minutes ago');
    expect(formatRelativeTime('2026-12-10T19:00:00.000Z', NOW)).toBe('3 hours ago');
    expect(formatRelativeTime('2026-12-09T22:00:00.000Z', NOW)).toBe('yesterday');
  });

  it('returns an empty string for invalid dates', () => {
    expect(formatRelativeTime('nope', NOW)).toBe('');
  });
});

describe('formatToolInput', () => {
  it('shows strings as is and other values as JSON', () => {
    expect(formatToolInput('ls -la')).toBe('ls -la');
    expect(formatToolInput({ path: 'a' })).toBe('{\n  "path": "a"\n}');
    expect(formatToolInput(null)).toBe('null');
    expect(formatToolInput(undefined)).toBe('');
  });
});

describe('countLines', () => {
  it('counts lines, ignoring a trailing newline', () => {
    expect(countLines('')).toBe(0);
    expect(countLines('a')).toBe(1);
    expect(countLines('a\nb\n')).toBe(2);
    expect(countLines('a\nb')).toBe(2);
  });
});

describe('describeTerminal', () => {
  const base = { key: 'e9', seq: 9, ts: '2026-12-10T22:00:00.000Z', kind: 'terminal' } as const;

  it('describes a crash with its exit code and OOM flag', () => {
    const item: TerminalItem = {
      ...base,
      status: 'crashed',
      reason: 'oom_killed',
      message: 'Sandbox container was killed: out of memory',
      exitCode: 137,
      oomKilled: true,
    };
    expect(describeTerminal(item)).toBe(
      'Crashed: the sandbox ran out of memory (exit code 137, OOM killed).',
    );
  });

  it('describes a stop and keeps unknown reasons verbatim', () => {
    const stopped: TerminalItem = {
      ...base,
      status: 'stopped',
      reason: 'user',
      message: null,
      exitCode: null,
      oomKilled: false,
    };
    expect(describeTerminal(stopped)).toBe('Stopped: stopped by you.');
    expect(describeTerminal({ ...stopped, status: 'failed', reason: 'new_reason' })).toBe(
      'Failed: new_reason.',
    );
  });
});
