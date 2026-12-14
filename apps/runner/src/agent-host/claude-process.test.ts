import { randomUUID } from 'node:crypto';
import * as acp from '@agentclientprotocol/sdk/unstable';
import {
  isMcpServerAcp,
  McpOverAcpCaller,
  type McpServerAcpDeclaration,
} from '@agentclientprotocol/sdk/unstable';
import { type HostedTool } from '@app/protocol';
import { expect, it, vi } from 'vitest';
import { z } from 'zod';
import { runClaudeAcpTurn } from './claude-process.js';

it.each([true, false])(
  'keeps hosted tools confined with system prompt append available: %s',
  async (canAppend) => {
    const instructionText = 'Run the focused checks for this organization.';
    const ready = vi.fn<(instructionsFromFile: boolean) => void>();
    const calls: HostedTool[] = [];
    const mcp = new McpOverAcpCaller();
    let workspace: McpServerAcpDeclaration;
    const toClient = new TransformStream<acp.AnyMessage, acp.AnyMessage>();
    const toAgent = new TransformStream<acp.AnyMessage, acp.AnyMessage>();
    const app = acp
      .agent()
      .onRequest(acp.methods.agent.initialize, ({ params }) => {
        expect(params.clientCapabilities).toMatchObject({
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        });
        return {
          protocolVersion: acp.PROTOCOL_VERSION,
          agentCapabilities: {
            mcpCapabilities: { acp: true },
            ...(canAppend ? { sessionCapabilities: { systemPrompt: {} } } : {}),
          },
        };
      })
      .onRequest(acp.methods.agent.session.new, ({ params }) => {
        expect(params.cwd).toBe('/isolated');
        expect(params.systemPrompt).toEqual(
          canAppend
            ? { mode: 'append', content: [{ type: 'text', text: instructionText }] }
            : undefined,
        );
        expect(params._meta).toMatchObject({
          claudeCode: {
            emitRawSDKMessages: [{ type: 'system', subtype: 'init' }],
            options: {
              tools: [],
              settingSources: canAppend ? [] : ['user'],
              skills: [],
              plugins: [],
              agents: {},
              strictMcpConfig: true,
              settings: { disableAllHooks: true },
              allowDangerouslySkipPermissions: false,
              extraArgs: { 'disable-slash-commands': null },
            },
          },
        });
        expect(params.mcpServers).toHaveLength(1);
        const declared = params.mcpServers[0];
        if (!isMcpServerAcp(declared)) throw new Error('Expected a workspace MCP declaration');
        workspace = declared;
        return { sessionId: 'confined-session' };
      })
      .onRequest(acp.methods.agent.session.prompt, async ({ client, params }) => {
        const prompt = params.prompt[0];
        if (prompt?.type !== 'text') throw new Error('Expected the hosted text prompt');
        expect(prompt.text).toMatch(/^Use only the workspace/);
        await expect(
          mcp.request(client, workspace.serverId, 'server/discover', {}),
        ).resolves.toMatchObject({
          result: { supportedVersions: ['2026-07-28'], capabilities: { tools: {} } },
        });
        const registered = await mcp.request(client, workspace.serverId, 'tools/list', {});
        const listed = z
          .object({
            result: z.object({ tools: z.array(z.object({ name: z.string() })) }),
          })
          .parse(registered);
        expect(listed.result.tools.map(({ name }) => name).sort()).toEqual([
          'edit',
          'list',
          'read',
          'search',
          'shell',
          'write',
        ]);
        await expect(
          client.request(acp.methods.client.fs.readTextFile, {
            sessionId: params.sessionId,
            path: '/another-home/token',
          }),
        ).rejects.toMatchObject({ code: -32601 });
        await expect(
          client.request(acp.methods.client.terminal.create, {
            sessionId: params.sessionId,
            command: 'sh',
          }),
        ).rejects.toMatchObject({ code: -32601 });
        await expect(
          mcp.request(
            client,
            workspace.serverId,
            'tools/call',
            { name: 'list' },
            {
              sessionId: params.sessionId,
            },
          ),
        ).rejects.toThrow();
        await client.notify('_claude/sdkMessage', {
          sessionId: params.sessionId,
          message: {
            type: 'system',
            subtype: 'init',
            claude_code_version: '2.1.341',
            cwd: '/isolated',
            tools: listed.result.tools.map(({ name }) => `mcp__workspace__${name}`),
            mcp_servers: [{ name: 'workspace', status: 'connected' }],
            skills: [],
            plugins: [],
          },
        });
        await expect(
          mcp.request(
            client,
            workspace.serverId,
            'tools/call',
            { name: 'host_exec' },
            {
              sessionId: params.sessionId,
            },
          ),
        ).resolves.toMatchObject({ error: { code: -32602 } });
        await expect(
          mcp.request(
            client,
            workspace.serverId,
            'tools/call',
            {
              name: 'read',
              arguments: { path: 'README.md' },
            },
            { sessionId: 'wrong-session' },
          ),
        ).rejects.toThrow();
        const answered = await mcp.request(
          client,
          workspace.serverId,
          'tools/call',
          {
            name: 'read',
            arguments: { path: 'README.md' },
          },
          { sessionId: params.sessionId },
        );
        expect(answered).toMatchObject({
          result: { content: [{ type: 'text', text: 'Sandbox README' }] },
        });
        await client.notify(acp.methods.client.session.update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Read it.' },
          },
        });
        return { stopReason: 'end_turn' as const };
      })
      .connect({ readable: toAgent.readable, writable: toClient.writable });
    try {
      const result = await runClaudeAcpTurn(
        { readable: toClient.readable, writable: toAgent.writable },
        '/isolated',
        { text: '/plugin install something', model: null, checkpoint: null, instructionText },
        (tool) => {
          calls.push(tool);
          return Promise.resolve({ callId: randomUUID(), ok: true, output: 'Sandbox README' });
        },
        ready,
        new AbortController().signal,
      );
      expect(calls).toEqual([{ kind: 'read', path: 'README.md' }]);
      expect(result).toMatchObject({ kind: 'done', text: 'Read it.' });
      expect(ready).toHaveBeenCalledExactlyOnceWith(!canAppend);
    } finally {
      app.close();
    }
  },
);

it.each(['Bash', 'missing'])('fails closed with a %s tool report', async (unexpected) => {
  const toClient = new TransformStream<acp.AnyMessage, acp.AnyMessage>();
  const toAgent = new TransformStream<acp.AnyMessage, acp.AnyMessage>();
  const app = acp
    .agent()
    .onRequest(acp.methods.agent.initialize, () => ({
      protocolVersion: acp.PROTOCOL_VERSION,
      agentCapabilities: { mcpCapabilities: { acp: true } },
    }))
    .onRequest(acp.methods.agent.session.new, () => ({ sessionId: 'session' }))
    .onRequest(acp.methods.agent.session.prompt, async ({ client }) => {
      if (unexpected !== 'missing') {
        await client.notify('_claude/sdkMessage', {
          sessionId: 'session',
          message: {
            type: 'system',
            subtype: 'init',
            claude_code_version: '2.1.341',
            cwd: '/isolated',
            tools: [unexpected],
            mcp_servers: [{ name: 'workspace', status: 'connected' }],
            skills: [],
            plugins: [],
          },
        });
      }
      return { stopReason: 'end_turn' as const };
    })
    .connect({ readable: toAgent.readable, writable: toClient.writable });
  try {
    await expect(
      runClaudeAcpTurn(
        { readable: toClient.readable, writable: toAgent.writable },
        '/isolated',
        { text: 'hello', model: null, checkpoint: null },
        () => {
          throw new Error('Unexpected sandbox tool');
        },
        () => {
          throw new Error('Unexpected authorization');
        },
        new AbortController().signal,
      ),
    ).rejects.toThrow('could not verify that only sandbox MCP tools are enabled');
  } finally {
    app.close();
  }
});
