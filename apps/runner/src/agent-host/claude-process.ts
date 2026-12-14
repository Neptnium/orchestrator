import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { Readable, Writable } from 'node:stream';
import * as acp from '@agentclientprotocol/sdk/unstable';
import { McpOverAcpProvider } from '@agentclientprotocol/sdk/unstable';
import {
  HostedToolAnswerSchema,
  HostedTurnInputSchema,
  HostedAgentInstructionsSchema,
  ModelGatewayTokenSchema,
  type HostedProcessStep,
  type HostedStep,
  type HostedTool,
} from '@app/protocol';
import {
  agentInstructionsMarkdown,
  writeAgentInstructions,
} from '../session/agent-instructions.js';
import { z } from 'zod';
import { secrets } from '../secrets.js';
import { hostedWorkspaceMcp } from './claude-mcp.js';

/** Fixed Linux launcher that confines the ACP client and every native agent process. */
export const HOST_CONFINEMENT = '/opt/runner/orch-agent-confine';

const CLAUDE_ADAPTER =
  '/opt/agent-cli/node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js';
const workspaceTools = ['list', 'read', 'write', 'edit', 'search', 'shell'].map(
  (name) => `mcp__workspace__${name}`,
);
const ToolReport = z.object({
  sessionId: z.string(),
  message: z.object({
    type: z.literal('system'),
    subtype: z.literal('init'),
    claude_code_version: z.literal('2.1.341'),
    cwd: z.string(),
    tools: z.array(z.string()),
    mcp_servers: z.tuple([
      z.object({ name: z.literal('workspace'), status: z.literal('connected') }),
    ]),
    skills: z.tuple([]),
    plugins: z.tuple([]),
  }),
});
const toolReportError = 'Hosted Claude could not verify that only sandbox MCP tools are enabled.';

const options = {
  tools: [],
  skills: [],
  plugins: [],
  agents: {},
  strictMcpConfig: true,
  allowDangerouslySkipPermissions: false,
  settings: { disableAllHooks: true },
  allowedTools: workspaceTools,
  persistSession: false,
  extraArgs: { 'disable-slash-commands': null },
} as const;

const input = HostedTurnInputSchema.extend({
  credential: ModelGatewayTokenSchema,
  model: z.string().nullable(),
  gatewayUrl: z.url(),
  instructions: HostedAgentInstructionsSchema.optional(),
});

function send(step: HostedProcessStep): void {
  process.stdout.write(JSON.stringify(step) + '\n');
}

/**
 * Runs a single experimental Claude turn inside the Linux confinement launcher.
 * Project settings, files, shell, and MCP commands are never sourced here.
 *
 * @param adapter - The immutable ACP adapter entry point.
 */
export async function runHostedClaudeProcess(adapter = CLAUDE_ADAPTER): Promise<void> {
  const home = process.env.HOME;
  if (home === undefined || process.env.ORCH_AGENT_HOST_NATIVE !== '1') {
    throw new Error('Hosted Claude requires the Linux confinement launcher');
  }
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const reader = lines[Symbol.asyncIterator]();
  try {
    const first = await reader.next();
    if (first.done) return;
    const turn = input.parse(JSON.parse(first.value));
    if (new URL(turn.gatewayUrl).protocol !== 'https:')
      throw new Error('Hosted Claude requires TLS');
    secrets.add(turn.credential);
    const instructions = agentInstructionsMarkdown(
      turn.instructions?.role ?? 'worker',
      turn.instructions?.markdown ?? '',
      turn.instructions?.workers === true,
    );
    await writeAgentInstructions(home, instructions);

    const child = spawn(process.execPath, [adapter], {
      cwd: home,
      env: {
        HOME: home,
        PATH: '/nonexistent',
        NODE_EXTRA_CA_CERTS: process.env.NODE_EXTRA_CA_CERTS,
        SSL_CERT_FILE: process.env.SSL_CERT_FILE,
        ANTHROPIC_AUTH_TOKEN: turn.credential,
        ANTHROPIC_BASE_URL: turn.gatewayUrl,
        CLAUDE_CONFIG_DIR: join(home, '.claude'),
        CLAUDE_CODE_EXECUTABLE: HOST_CONFINEMENT,
        ORCH_AGENT_HOST_NATIVE: '1',
        ENABLE_TOOL_SEARCH: 'false',
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        DISABLE_AUTOUPDATER: '1',
      },
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    let queue = Promise.resolve();
    const forward = (tool: HostedTool, signal: AbortSignal) => {
      const pending = queue.then(async () => {
        signal.throwIfAborted();
        const callId = randomUUID();
        send({ kind: 'tool', callId, tool });
        const response = await reader.next();
        if (response.done) throw new Error('The hosted turn closed');
        const result = HostedToolAnswerSchema.parse(JSON.parse(response.value));
        if (result.callId !== callId) throw new Error('Mismatched sandbox tool answer');
        return result;
      });
      queue = pending.then(
        () => undefined,
        () => undefined,
      );
      return pending;
    };
    const target = acp.ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout));
    const stopped = new AbortController();
    const disconnect = () => {
      stopped.abort();
    };
    child.on('error', disconnect);
    child.on('exit', disconnect);
    child.stdin.on('error', disconnect);
    try {
      send(
        await runClaudeAcpTurn(
          target,
          home,
          { ...turn, instructionText: instructions },
          forward,
          (instructionsFromFile) => {
            send({ kind: 'ready', instructionsFromFile: instructionsFromFile ? true : undefined });
          },
          stopped.signal,
        ),
      );
    } finally {
      child.kill('SIGKILL');
    }
  } catch (error) {
    send({
      kind: 'failed',
      reason:
        error instanceof Error && error.message === toolReportError
          ? toolReportError
          : 'Hosted Claude initialization or turn failed. Check the host and model gateway configuration.',
    });
  } finally {
    lines.close();
    process.stdin.destroy();
  }
}

/**
 * Opens an isolated ACP session and serves its one sandbox-only MCP server.
 *
 * @param target - The ACP stream of the confined adapter.
 * @param home - The turn's empty private directory.
 * @param turn - The prompt, chosen model, and bounded previous context.
 * @param forward - The current turn's relay to the sandbox.
 * @param ready - Authorizes the model gateway after tool verification and reports whether the turn loaded its instructions from disk.
 * @param signal - Aborted when the adapter disconnects.
 * @returns The final assistant text and conversation checkpoint.
 */
export async function runClaudeAcpTurn(
  target: acp.Stream,
  home: string,
  turn: { text: string; model: string | null; checkpoint: string | null; instructionText?: string },
  forward: (
    tool: HostedTool,
    signal: AbortSignal,
  ) => Promise<z.infer<typeof HostedToolAnswerSchema>>,
  ready: (instructionsFromFile: boolean) => void,
  signal: AbortSignal,
): Promise<Extract<HostedStep, { kind: 'done' }>> {
  signal.throwIfAborted();
  const mcp = new McpOverAcpProvider();
  let sessionId: string | undefined;
  let live = false;
  let verified = false;
  let instructionsFromFile = false;
  let text = '';
  let acceptReport = () => {};
  let rejectReport = () => {};
  const report = new Promise<void>((resolve, reject) => {
    acceptReport = resolve;
    rejectReport = () => {
      reject(new Error(toolReportError));
    };
  });
  void report.catch(() => undefined);
  const app = acp
    .client({ name: 'orch-agent-host' })
    .onRequest(acp.methods.client.mcp.message, mcp.handleRequest)
    .onRequest(acp.methods.client.session.requestPermission, () => ({
      outcome: { outcome: 'cancelled' as const },
    }))
    .onNotification('_claude/sdkMessage', z.unknown(), ({ params }) => {
      const received = ToolReport.safeParse(params);
      if (
        !live ||
        verified ||
        !received.success ||
        received.data.sessionId !== sessionId ||
        received.data.message.cwd !== home ||
        received.data.message.tools.length !== workspaceTools.length ||
        workspaceTools.some((name) => !received.data.message.tools.includes(name))
      ) {
        verified = false;
        rejectReport();
        connection.close();
        return;
      }
      verified = true;
      ready(instructionsFromFile);
      acceptReport();
    })
    .onNotification(acp.methods.client.session.update, ({ params }) => {
      if (
        verified &&
        sessionId === params.sessionId &&
        params.update.sessionUpdate === 'agent_message_chunk' &&
        params.update.content.type === 'text'
      ) {
        text = (text + params.update.content.text).slice(0, 4096);
      }
    });
  const connection = app.connect(target);
  const disconnect = () => {
    connection.close();
  };
  signal.addEventListener('abort', disconnect, { once: true });
  const registration = mcp.registerServer(connection.agent, {
    name: 'workspace',
    handler: hostedWorkspaceMcp(forward),
    maxActiveRequests: 8,
    admit: (request) => {
      if (
        request.method === 'tools/call' &&
        (!verified || (request.sessionId !== undefined && request.sessionId !== sessionId))
      ) {
        request.rejectSession();
      }
    },
  });
  try {
    const initialized = await connection.agent.request(acp.methods.agent.initialize, {
      protocolVersion: acp.PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    });
    if (initialized.agentCapabilities?.mcpCapabilities?.acp !== true) {
      throw new Error('Claude ACP did not advertise MCP-over-ACP');
    }
    const appendText =
      initialized.agentCapabilities.sessionCapabilities?.systemPrompt == null
        ? undefined
        : turn.instructionText;
    instructionsFromFile = turn.instructionText !== undefined && appendText === undefined;
    const session = await connection.agent
      .request(acp.methods.agent.session.new, {
        cwd: home,
        mcpServers: [registration.declaration],
        ...(appendText === undefined
          ? {}
          : {
              systemPrompt: {
                mode: 'append' as const,
                content: [{ type: 'text' as const, text: appendText }],
              },
            }),
        _meta: {
          claudeCode: {
            options: {
              ...options,
              settingSources: instructionsFromFile ? ['user'] : [],
              ...(turn.model === null ? {} : { model: turn.model }),
            },
            emitRawSDKMessages: [{ type: 'system', subtype: 'init' }],
          },
        },
      })
      .catch(() => {
        throw new Error(toolReportError);
      });
    sessionId = z.object({ sessionId: z.string().min(1) }).parse(session).sessionId;
    live = true;
    const history = turn.checkpoint === null ? '' : `\nRecent conversation:\n${turn.checkpoint}\n`;
    const prompt = connection.agent.request(acp.methods.agent.session.prompt, {
      sessionId,
      prompt: [
        {
          type: 'text',
          text: `Use only the workspace MCP tools for repository operations. Paths in those tools are relative to the sandbox workspace.\n${history}\nCurrent user message:\n${turn.text}`,
        },
      ],
    });
    const timeout = setTimeout(rejectReport, 10_000);
    try {
      await Promise.all([
        report,
        prompt.finally(() => {
          if (!verified) rejectReport();
        }),
      ]);
    } finally {
      clearTimeout(timeout);
    }
    const redacted = secrets.redact(text);
    return {
      kind: 'done',
      text: redacted.slice(0, 4096),
      checkpoint: secrets
        .redact(`${history}\nUser: ${turn.text}\nAssistant: ${redacted}`)
        .slice(-4096),
    };
  } finally {
    live = false;
    connection.close();
    signal.removeEventListener('abort', disconnect);
  }
}
