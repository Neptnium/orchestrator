import { describe, expect, it } from 'vitest';
import {
  countLines,
  describeTerminal,
  formatAge,
  formatDuration,
  formatRelativeTime,
  formatToolInput,
} from './format';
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

describe('formatAge', () => {
  const now = Date.parse('2026-12-11T12:00:00Z');
  it('uses the compact sidebar units', () => {
    expect(formatAge('2026-12-11T11:59:30Z', now)).toBe('now');
    expect(formatAge('2026-12-11T12:00:30Z', now)).toBe('now');
    expect(formatAge('2026-12-11T11:55:00Z', now)).toBe('5m');
    expect(formatAge('2026-12-11T09:30:00Z', now)).toBe('2h');
    expect(formatAge('2026-12-08T12:00:00Z', now)).toBe('3d');
    expect(formatAge('2026-10-30T12:00:00Z', now)).toBe('6w');
    expect(formatAge('nope', now)).toBe('');
  });
});

describe('formatDuration', () => {
  it('shows seconds, then minutes and seconds, then minutes, then hours', () => {
    expect(formatDuration(-5)).toBe('0s');
    expect(formatDuration(52_400)).toBe('52s');
    expect(formatDuration(252_000)).toBe('4m 12s');
    expect(formatDuration(240_000)).toBe('4m');
    expect(formatDuration(7 * 60_000 + 5_000)).toBe('7m 5s');
    expect(formatDuration(42 * 60_000 + 5_000)).toBe('42m');
    expect(formatDuration(65 * 60_000)).toBe('1h 5m');
    expect(formatDuration(120 * 60_000)).toBe('2h');
  });
});

describe('formatToolInput', () => {
  it('shows a lone shell command as the command itself', () => {
    expect(formatToolInput({ command: 'pnpm test' })).toBe('pnpm test');
    expect(formatToolInput({ command: 'ls', cwd: '/' })).toBe(
      '{\n  "command": "ls",\n  "cwd": "/"\n}',
    );
  });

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
