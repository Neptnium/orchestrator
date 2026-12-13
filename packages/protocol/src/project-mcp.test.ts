import { describe, expect, it } from 'vitest';
import { ProjectMcpServersSchema } from './project-mcp.js';
import { applyProjectSettingsPatch, ProjectSettingsSchema } from './project-settings.js';

const stdio = { name: 'fixture', type: 'stdio', command: 'node' };
const http = { name: 'tools', type: 'http', url: 'https://tools.example.test/mcp' };

describe('project MCP settings', () => {
  it('defaults old records and replaces just the list on patch', () => {
    const prior = ProjectSettingsSchema.parse({ egress: { allowedHosts: ['tools.example.test'] } });
    expect(prior.mcpServers).toEqual([]);
    const list = ProjectMcpServersSchema.parse([stdio, http]);
    expect(list).toEqual([
      { ...stdio, args: [], env: [] },
      { ...http, headers: [] },
    ]);
    const next = applyProjectSettingsPatch(prior, { mcpServers: list });
    expect(next).toEqual({ ...prior, mcpServers: list });
    expect(applyProjectSettingsPatch(next, { mcpServers: [] })).toEqual(prior);
  });

  it.each(
    [
      [{ ...stdio, command: '' }],
      [{ ...stdio, args: ['${HOME}'] }],
      [{ ...stdio, env: [{ name: 'MODE', from: 'ORCH_RUNNER_TOKEN' }] }],
      [{ ...stdio, env: [{ name: 'MODE', from: 'PROJECT_MODE', value: 'sample' }] }],
      [stdio, { ...http, name: 'Fixture' }],
      [{ ...http, headers: [{ name: 'Authorization', value: 'sample' }] }],
      [{ ...http, headers: [{ name: 'Proxy-Authorization', from: 'TOKEN' }] }],
      [
        {
          ...http,
          headers: [
            { name: 'Authorization', from: 'TOKEN' },
            { name: 'authorization', from: 'OTHER' },
          ],
        },
      ],
      [{ ...http, url: 'file:///tmp/server' }],
      [{ ...http, url: 'https://user@tools.example.test/mcp' }],
      [{ ...http, url: 'https://tools.example.test/mcp?login=sample' }],
      [{ ...http, url: 'https://tools.example.test/mcp#fragment' }],
      [{ ...http, url: 'https://${ENDPOINT}/mcp' }],
    ].map((servers) => ({ servers })),
  )('refuses invalid or inline configuration ($servers)', ({ servers }) => {
    expect(ProjectMcpServersSchema.safeParse(servers).success).toBe(false);
  });
});
