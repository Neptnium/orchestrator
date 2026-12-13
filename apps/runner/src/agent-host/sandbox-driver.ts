import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import {
  AGENT_HOST_TOOL_BYTES,
  isWorkspacePath,
  MAX_PROMPT_LENGTH,
  type HostedStep,
  type HostedTool,
  type HostedToolAnswer,
  type ToolKind,
} from '@app/protocol';
import {
  FatalDriverError,
  type AgentDriver,
  type AgentSession,
  type DriverSessionContext,
  type TurnContext,
} from '../drivers/agent-driver.js';
import { FakeAgentDriver } from '../drivers/fake-agent-driver.js';
import { secrets, withoutSecrets } from '../secrets.js';
import { workspaceRpc, writeWorkspaceText } from '../workspace/rpc.js';
import type { HostedSandboxChannel } from './sandbox-channel.js';

const exec = promisify(execFile);
const toolKinds = {
  list: 'read',
  read: 'read',
  write: 'edit',
  edit: 'edit',
  shell: 'execute',
  search: 'search',
  exec: 'execute',
} as const satisfies Record<HostedTool['kind'], ToolKind>;

async function execute(
  dataDir: string,
  ctx: DriverSessionContext,
  tool: HostedTool,
  signal: AbortSignal,
): Promise<string> {
  const { workdir } = ctx;
  signal.throwIfAborted();
  switch (tool.kind) {
    case 'list':
    case 'read': {
      const path = tool.kind === 'list' ? (tool.path ?? '') : tool.path;
      if (!isWorkspacePath(path)) throw new Error('Invalid workspace path');
      const result = await workspaceRpc(
        dataDir,
        workdir,
        tool.kind === 'list'
          ? { op: 'list', path }
          : { op: 'read', path, maxBytes: AGENT_HOST_TOOL_BYTES },
      );
      if (result.status !== 'ok') throw new Error(result.error.message);
      if (result.response.op === 'list')
        return result.response.entries.map(({ name }) => name).join('\n');
      if (result.response.op === 'read') return result.response.content ?? '';
      throw new Error('Unexpected workspace response');
    }
    case 'write':
      await writeWorkspaceText(dataDir, workdir, tool.path, tool.text, signal);
      return 'File written';
    case 'edit':
      await writeWorkspaceText(dataDir, workdir, tool.path, tool.newText, signal, tool.oldText);
      return 'File edited';
    case 'search':
    case 'shell':
    case 'exec': {
      const [file, ...args] =
        tool.kind === 'search'
          ? ['git', 'grep', '--no-index', '-n', '-F', '-e', tool.text, '--', '.']
          : tool.kind === 'shell'
            ? ['/bin/sh', '-c', tool.command]
            : tool.argv;
      if (file === undefined || file.length === 0) throw new Error('Missing executable');
      try {
        return (
          await exec(file, args, {
            cwd: workdir,
            signal,
            timeout: 5000,
            maxBuffer: AGENT_HOST_TOOL_BYTES,
            env: { ...withoutSecrets(process.env), ...ctx.env },
          })
        ).stdout;
      } catch (error) {
        if (tool.kind === 'search' && (error as { code?: unknown }).code === 1) return '';
        throw new Error('Workspace command failed', { cause: error });
      }
    }
  }
}

async function runTool(
  dataDir: string,
  ctx: DriverSessionContext,
  turn: TurnContext,
  { callId, tool }: Extract<HostedStep, { kind: 'tool' }>,
  signal: AbortSignal,
): Promise<HostedToolAnswer> {
  const kind = toolKinds[tool.kind];
  const title =
    tool.kind === 'exec'
      ? tool.argv.join(' ')
      : tool.kind === 'shell'
        ? tool.command
        : `Workspace ${tool.kind}`;
  turn.emit({
    type: 'tool.call',
    payload: { turnId: turn.turnId, toolCallId: callId, name: tool.kind, title, kind, input: tool },
  });
  let ok = false;
  let output: string;
  try {
    if (kind === 'execute' || kind === 'edit') {
      const permission = await turn.requestPermission({
        toolCallId: callId,
        title,
        description: null,
        options: [
          { optionId: 'allow', label: 'Allow', kind: 'allow_once' },
          { optionId: 'deny', label: 'Deny', kind: 'reject_once' },
        ],
      });
      if (permission.decision !== 'allow') throw new Error('Workspace tool denied');
    }
    output = await execute(dataDir, ctx, tool, signal);
    ok = true;
  } catch (error) {
    const systemError = error instanceof Error && 'code' in error;
    output = error instanceof Error && !systemError ? error.message : 'Workspace tool failed';
  }
  signal.throwIfAborted();
  const bytes = Buffer.from(secrets.redact(output));
  output = new TextDecoder().decode(bytes.subarray(0, AGENT_HOST_TOOL_BYTES), {
    stream: bytes.length > AGENT_HOST_TOOL_BYTES,
  });
  turn.emit({
    type: 'tool.result',
    payload: {
      turnId: turn.turnId,
      toolCallId: callId,
      status: ok ? 'completed' : 'failed',
      output,
    },
  });
  return { callId, ok, output };
}

/** The workspace half of an agent-host driver. */
export class HostedSandboxDriver implements AgentDriver {
  constructor(
    readonly id: 'fake' | 'claude-code',
    private readonly dataDir: string,
    private readonly channel: HostedSandboxChannel,
  ) {}

  /**
   * Prepares a sandbox-side facade. Turns run in a separate agent host process.
   *
   * @param ctx - Local workspace and permission context.
   * @returns An agent session that delegates turns across the gateway.
   */
  async startSession(ctx: DriverSessionContext): Promise<AgentSession> {
    if (Object.keys(ctx.credential ?? {}).length !== 0 || ctx.modelGateway !== undefined) {
      throw new FatalDriverError(
        'Agent host mode received a sandbox agent credential',
        'driver_unavailable',
      );
    }
    // Reuse the fake catalog and settings validation. Its local turn runner is
    // never exposed by the facade.
    const local = this.id === 'fake' ? await new FakeAgentDriver(0).startSession(ctx) : null;
    const { sessionId } = ctx;
    const checkpointPath =
      ctx.conversation === undefined
        ? null
        : join(ctx.conversation.directory, 'hosted-fake-checkpoint.txt');
    return {
      modelCatalog: () => local?.modelCatalog?.() ?? null,
      configure: async (settings) => {
        await local?.configure?.(settings);
      },
      close: async () => {
        await local?.close();
      },
      runTurn: async (turn) => {
        if (turn.attachments?.length) throw new Error('Hosted turns do not accept attachments');
        if (turn.source?.kind === 'review_request')
          throw new Error('Hosted turns do not run scripted reviews');
        const turnId = randomUUID();
        const channel = this.channel;
        const remote = new AbortController();
        const signal = AbortSignal.any([turn.signal, remote.signal]);
        const ids = { sessionId, turnId };
        try {
          const checkpoint =
            checkpointPath === null
              ? null
              : await readFile(checkpointPath, { encoding: 'utf8', signal }).catch(
                  (error: unknown) => {
                    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
                    throw error;
                  },
                );
          let step = await channel.exchange(
            {
              action: 'start',
              ...ids,
              text: turn.text.slice(0, MAX_PROMPT_LENGTH),
              checkpoint: checkpoint?.slice(0, 4096) ?? null,
            },
            signal,
          );
          let tool: { started: number; answer?: HostedToolAnswer } | null = null;
          for (;;) {
            if (step?.kind === 'failed')
              throw new Error(step.reason ?? 'Agent host disconnected or unavailable');
            if (step?.kind === 'done') {
              if (checkpointPath !== null && step.checkpoint !== undefined) {
                const temporary = checkpointPath + '.tmp';
                await writeFile(temporary, step.checkpoint, { mode: 0o600, flush: true, signal });
                await rename(temporary, checkpointPath);
              }
              turn.emit({
                type: 'assistant.delta',
                payload: { turnId: turn.turnId, messageId: turnId, text: step.text },
              });
              return { stopReason: 'end_turn', usage: null };
            }
            if (step?.kind === 'tool' && tool === null) {
              const pending: { started: number; answer?: HostedToolAnswer } = {
                started: performance.now(),
              };
              tool = pending;
              void runTool(this.dataDir, ctx, turn, step, signal).then(
                (answer) => {
                  pending.answer = answer;
                },
                () => {
                  remote.abort();
                },
              );
            }
            const waiting = tool !== null && performance.now() - tool.started > 1000;
            await delay(waiting ? 150 : 35, undefined, { signal });
            if (tool?.answer !== undefined) {
              step = await channel.exchange(
                { action: 'answer', ...ids, answer: tool.answer },
                signal,
              );
              tool = null;
            } else {
              step = await channel.exchange({ action: 'poll', ...ids }, signal);
            }
          }
        } finally {
          remote.abort();
          channel.close(sessionId, turnId);
        }
      },
    };
  }
}
