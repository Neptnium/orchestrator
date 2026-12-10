import { describe, expect, it } from 'vitest';
import { parseDockerHost } from './docker-host.js';

describe('parseDockerHost', () => {
  it('parses a TCP endpoint into plain HTTP options', () => {
    expect(parseDockerHost('tcp://socket-proxy:2375')).toEqual({
      protocol: 'http',
      host: 'socket-proxy',
      port: 2375,
    });
    expect(parseDockerHost('tcp://127.0.0.1:23750/')).toEqual({
      protocol: 'http',
      host: '127.0.0.1',
      port: 23750,
    });
  });

  it('keeps plain HTTP even on port 2376 (no implicit TLS)', () => {
    expect(parseDockerHost('tcp://docker:2376').protocol).toBe('http');
  });

  it('parses a unix socket path', () => {
    expect(parseDockerHost('unix:///var/run/docker.sock')).toEqual({
      socketPath: '/var/run/docker.sock',
    });
  });

  it('rejects other schemes and malformed values', () => {
    expect(() => parseDockerHost('http://docker:2375')).toThrow(/Unsupported/);
    expect(() => parseDockerHost('ssh://user@host')).toThrow(/Unsupported/);
    expect(() => parseDockerHost('tcp://docker')).toThrow(/host:port/);
    expect(() => parseDockerHost('unix://')).toThrow(/unix:\/\/\/path/);
    expect(() => parseDockerHost('unix://host/sock')).toThrow(/unix:\/\/\/path/);
    expect(() => parseDockerHost('not a url')).toThrow(/Invalid/);
  });

  it('rejects credentials without echoing them', () => {
    let message = '';
    try {
      parseDockerHost('tcp://user:hunter2-secret@docker:2375');
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/credentials/);
    expect(message).not.toContain('hunter2-secret');
  });
});
