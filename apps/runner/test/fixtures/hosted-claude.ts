import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import * as acp from '@agentclientprotocol/sdk/unstable';
import { AGENT_HOST_WS_PATH } from '@app/protocol';
import { z } from 'zod';
import { runHostedClaudeProcess } from '../../src/agent-host/claude-process.js';
import { AgentHost } from '../../src/agent-host/host.js';
import { createLogger } from '../../src/log.js';

const file = fileURLToPath(import.meta.url);
const home = process.env.HOME!;
if (process.argv[2] === 'host') {
  const stop = new AbortController();
  process.once('SIGTERM', () => {
    stop.abort();
  });
  process.once('SIGINT', () => {
    stop.abort();
  });
  const host = new AgentHost(
    new URL(AGENT_HOST_WS_PATH, process.env.ORCH_AGENT_HOST_URL).href,
    process.env.ORCH_AGENT_HOST_TOKEN!,
    file,
    createLogger('error'),
    true,
    (cwd, env, signal) =>
      spawn(process.execPath, [file, 'child'], {
        cwd,
        signal,
        env: { ...env, ORCH_AGENT_HOST_NATIVE: '1' },
        detached: true,
        stdio: ['pipe', 'pipe', 'inherit'],
      }),
  );
  await host.run(stop.signal);
} else if (process.argv[2] === 'child') {
  await runHostedClaudeProcess(file);
} else {
  const mcp = new acp.McpOverAcpCaller();
  let serverId: string;
  const connection = acp
    .agent()
    .onRequest(acp.methods.agent.initialize, () => ({
      protocolVersion: acp.PROTOCOL_VERSION,
      agentCapabilities: {
        mcpCapabilities: { acp: true },
        sessionCapabilities: { systemPrompt: {} },
      },
    }))
    .onRequest(acp.methods.agent.session.new, async ({ params }) => {
      z.object({
        claudeCode: z.object({ options: z.object({ tools: z.tuple([]) }) }),
      }).parse(params._meta);
      const [claudeInstructions, codexInstructions] = await Promise.all([
        readFile(join(home, '.claude', 'CLAUDE.md'), 'utf8'),
        readFile(join(home, '.codex', 'AGENTS.md'), 'utf8'),
      ]);
      const prompt = params.systemPrompt;
      const firstBlock = prompt?.content[0];
      if (
        prompt?.mode !== 'append' ||
        prompt.content.length !== 1 ||
        firstBlock?.type !== 'text' ||
        firstBlock.text !== claudeInstructions ||
        codexInstructions !== claudeInstructions
      ) {
        throw new Error('Hosted instructions must match the private home files');
      }
      if (params.mcpServers.length !== 1) throw new Error('Invalid hosted tool options');
      const declared = params.mcpServers[0];
      if (!acp.isMcpServerAcp(declared)) throw new Error('Missing hosted MCP server');
      serverId = declared.serverId;
      return { sessionId: 'scripted-claude' };
    })
    .onRequest(acp.methods.agent.session.prompt, async ({ client, params }) => {
      const { sessionId } = params;
      const listed = await mcp.request(client, serverId, 'tools/list', {});
      const {
        result: { tools },
      } = z
        .object({
          result: z.object({ tools: z.array(z.object({ name: z.string() })) }),
        })
        .parse(listed);
      await client.notify('_claude/sdkMessage', {
        sessionId,
        message: {
          type: 'system',
          subtype: 'init',
          claude_code_version: '2.1.341',
          cwd: home,
          tools: tools.map(({ name }) => `mcp__workspace__${name}`),
          mcp_servers: [{ name: 'workspace', status: 'connected' }],
          skills: [],
          plugins: [],
        },
      });
      const text = params.prompt[0];
      if (text?.type !== 'text' || !process.env.ANTHROPIC_AUTH_TOKEN)
        throw new Error('Required hosted turn input is missing');
      const response = await fetch(`${process.env.ANTHROPIC_BASE_URL}/v1/messages`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${process.env.ANTHROPIC_AUTH_TOKEN}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'scripted',
          messages: [{ role: 'user', content: text.text }],
        }),
      });
      if (!response.ok) throw new Error(`The model gateway returned ${response.status}`);
      await response.json();
      const pending = text.text.endsWith('wait for approval');
      const call = (name: string, args: Record<string, string>) =>
        mcp.request(client, serverId, 'tools/call', { name, arguments: args }, { sessionId });
      const result = pending ? await call('shell', { command: 'pwd' }) : await call('list', {});
      z.object({ result: z.object({ isError: z.literal(false) }) }).parse(result);
      await client.notify(acp.methods.client.session.update, {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: text.text.includes('Recent conversation:')
              ? 'Claude recalled the prior turn.'
              : 'Claude used the sandbox.',
          },
        },
      });
      return { stopReason: 'end_turn' as const };
    })
    .connect(acp.ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)));
  await connection.closed;
}
