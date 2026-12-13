import { ProjectMcpServersSchema } from '@app/protocol';
import { expect, it, vi } from 'vitest';
import { agentEnvironment } from './agent-process.js';
import { resolveMcpServers } from './project-mcp.js';

it('skips missing variables, malformed header values and direct destinations in restricted mode', () => {
  const unavailable = vi.fn();
  const servers = ProjectMcpServersSchema.parse([
    { name: 'missing', type: 'stdio', command: 'node', env: [{ name: 'KEY', from: 'UNSET' }] },
    {
      name: 'malformed',
      type: 'http',
      url: 'https://tools.example.test/mcp',
      headers: [{ name: 'Authorization', from: 'INVALID' }],
    },
    { name: 'internal', type: 'http', url: 'http://SERVER./mcp' },
    {
      name: 'fixture',
      type: 'stdio',
      command: 'node',
      env: [{ name: 'MODE', from: 'LOCAL_MODE' }],
    },
  ]);
  expect(
    resolveMcpServers(
      {
        servers,
        variables: { LOCAL_MODE: 'enabled', INVALID: 'one\ntwo' },
        directHosts: ['server'],
        unavailable,
      },
      { http: true },
    ),
  ).toEqual([
    { name: 'fixture', type: 'stdio', command: 'node', args: [], env: { MODE: 'enabled' } },
  ]);
  expect(unavailable.mock.calls).toEqual([
    ['missing', 'project environment variable UNSET is unset'],
    ['malformed', 'a project environment value is invalid as an HTTP header'],
    ['internal', 'the destination bypasses the restricted egress proxy'],
  ]);
});

it('keeps the restricted proxy configuration above project variable overrides', () => {
  const base = {
    ORCH_RESTRICTED_EGRESS: '1',
    HTTPS_PROXY: 'http://proxy.example.test:3128',
    https_proxy: 'http://proxy.example.test:3128',
    NO_PROXY: 'localhost,server',
    no_proxy: 'localhost,server',
    NODE_USE_ENV_PROXY: '1',
  };
  const env = agentEnvironment(base, {
    HTTPS_PROXY: '',
    https_proxy: '',
    NO_PROXY: '*',
    no_proxy: '*',
    NODE_USE_ENV_PROXY: '0',
    ALL_PROXY: 'http://example.test:3128',
  });
  const { ORCH_RESTRICTED_EGRESS: _marker, ...expected } = base;
  expect(env).toEqual({ NO_BROWSER: '1', ...expected });
});
