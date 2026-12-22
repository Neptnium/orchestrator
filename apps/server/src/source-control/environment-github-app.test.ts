import { describe, expect, it } from 'vitest';
import { storedGitHubBaseUrl } from './environment-github-app.js';

describe('storedGitHubBaseUrl', () => {
  it('is github.com for github.com with its public API', () => {
    expect(storedGitHubBaseUrl({ host: 'github.com', apiUrl: 'https://api.github.com' })).toBe(
      'https://github.com',
    );
  });

  it('is the host of a GitHub Enterprise Server whose API is under /api/v3', () => {
    expect(
      storedGitHubBaseUrl({ host: 'ghe.example.com', apiUrl: 'https://ghe.example.com/api/v3' }),
    ).toBe('https://ghe.example.com');
    expect(
      storedGitHubBaseUrl({ host: 'ghe.internal:8080', apiUrl: 'http://ghe.internal:8080/api/v3' }),
    ).toBe('http://ghe.internal:8080');
  });

  it('is null when the API is not the one a stored connection uses for that host', () => {
    expect(
      storedGitHubBaseUrl({ host: 'github.com', apiUrl: 'https://proxy.example.com' }),
    ).toBeNull();
    expect(
      storedGitHubBaseUrl({ host: 'github.com', apiUrl: 'https://github.com/api/v3' }),
    ).toBeNull();
    expect(
      storedGitHubBaseUrl({ host: 'ghe.example.com', apiUrl: 'https://api.ghe.example.com' }),
    ).toBeNull();
    expect(
      storedGitHubBaseUrl({ host: 'ghe.example.com', apiUrl: 'https://other.example.com/api/v3' }),
    ).toBeNull();
  });
});
