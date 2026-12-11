import { afterEach, describe, expect, it, vi } from 'vitest';
import { JsonLogger } from './logger.js';
import { secrets } from './secrets.js';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('F07: the server logger redacts known secrets', () => {
  it('never writes a registered secret value', () => {
    secrets.add('synthetic-server-secret-for-tests');
    const lines: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      lines.push(String(chunk));
      return true;
    });
    new JsonLogger('info').warn('token synthetic-server-secret-for-tests', {
      detail: 'x synthetic-server-secret-for-tests',
    });
    expect(lines.join('')).not.toContain('synthetic-server-secret-for-tests');
    expect(lines.join('')).toContain('[redacted]');
  });

  it('redacts a password that JSON escapes (quote, backslash)', () => {
    const password = 'synthetic"admin\\password';
    secrets.add(password);
    const lines: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      lines.push(String(chunk));
      return true;
    });
    new JsonLogger('info').warn('login failed', { password });
    const line = lines.join('');
    expect(line).not.toContain(JSON.stringify(password).slice(1, -1));
    expect(JSON.parse(line)).toMatchObject({ password: '[redacted]' });
  });
});
