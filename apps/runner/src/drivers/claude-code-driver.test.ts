import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { text as streamText } from 'node:stream/consumers';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as acp from '@agentclientprotocol/sdk/unstable';
import { describe, expect, it, vi } from 'vitest';
import { createLogger } from '../log.js';
import {
  type DriverAttachment,
  type DriverEvent,
  type DriverSessionEvent,
  AgentOptionsRefusedError,
  FatalDriverError,
  type PermissionDecision,
  type PermissionRequest,
} from './agent-driver.js';
import { ClaudeCodeDriver } from './claude-code-driver.js';

/**
 * How the pinned adapter, `@agentclientprotocol/claude-agent-acp` 0.119.2,
 * asks to leave plan mode in a session that offers auto and bypass modes:
 * the options of `buildExitPlanModePermissionOptions`
 * (`dist/permissions/options/tools.js`), in its order, and the mode each
 * selected option switches Claude Code to (`exitPlanMode`,
 * `dist/permissions/effects.js`). Copied from the package source; it was
 * read, never run. 0.119.2 no longer offers the three "clear context"
 * options (`exit-plan-clear-*`) that 0.117.0 added for a setting: the list
 * below is the whole list now.
 */
const ADAPTER_EXIT_PLAN_OPTIONS: acp.PermissionOption[] = [
  { optionId: 'exit-plan-auto', name: 'Yes, and use auto mode', kind: 'allow_always' },
  { optionId: 'exit-plan-bypass', name: 'Yes, and bypass permissions', kind: 'allow_always' },
  { optionId: 'exit-plan-default', name: 'Yes, manually approve edits', kind: 'allow_once' },
  { optionId: 'reject', name: 'No, keep planning', kind: 'reject_once' },
];
const ADAPTER_EXIT_PLAN_MODES: Record<string, string> = {
  'exit-plan-auto': 'auto',
  'exit-plan-bypass': 'bypassPermissions',
  'exit-plan-default': 'default',
};

/**
 * A scripted ACP agent, in process, speaking the real protocol through the
 * real SDK: it streams text, reports a read tool, asks permission for a
 * command, and reports the command's outcome according to the answer.
 */
interface AgentOptions {
  failSessionNew?: boolean;
  allowLoad?: boolean;
  waitForCancel?: boolean;
  promptUsage?: unknown;
  promptError?: Error;
  /**
   * Mode catalog returned by session/new (default: Auto current, Manual
   * available; `adapter`: the five modes adapter 0.119.2 offers, Auto current).
   */
  modes?:
    'auto-with-manual' | 'absent' | 'no-manual' | 'already-manual' | 'adapter' | 'manual-only';
  /**
   * session/set_mode to `auto` succeeds but the agent then reports this mode,
   * as adapter 0.119.2 does for a model without auto mode (`acceptEdits`).
   */
  autoFallback?: string;
  /** session/set_mode answers with an error. */
  setModeFails?: boolean;
  /** session/set_mode succeeds but the agent then reports this mode. */
  setModeReports?: string;
  /** The agent reports this mode in the middle of a turn. */
  modeDuringTurn?: string;
  // Modes reported during a turn that then ends normally.
  modesThenEnd?: string[];
  /** The turn leaves plan mode the way adapter 0.119.2 does (ADAPTER_EXIT_PLAN_OPTIONS). */
  exitPlan?: boolean;
  modelSettings?: boolean;
  /**
   * With `modelSettings`: the adapter's `ultracode` option on every model and
   * `fast` on `reasoning` only, as on/off selects (adapter 0.119.2,
   * session-fast-mode.js and session-ultracode.js, unchanged since 0.117.0).
   */
  agentOptions?: boolean;
  /**
   * After a model switch the effort option shows this level, the one Claude
   * Code runs, instead of `default` (adapter 0.119.2, session-effort.js
   * `withEffortInEffect`).
   */
  effortInEffect?: string;
  /** Fast mode is accepted, then turned off with this reason (late refusal). */
  fastRefusal?: string;
  /** The adapter advertises and answers `session/resume`. */
  resume?: boolean;
  /**
   * How `session/resume` fails: `once` refuses the new settings and accepts
   * the old ones back, `always` refuses both, `bypass` reports another mode.
   */
  resumeFails?: 'once' | 'always' | 'bypass';
  /** Name of the `reasoning` model row (default "Reasoning"). */
  reasoningLabel?: string;
  stopWithOpenTool?: acp.StopReason;
  timeline?: boolean;
  systemPrompt?: boolean;
  mcp?: boolean;
  /** Session updates the turn sends as they are, then ends (recorded adapter shapes). */
  replay?: acp.SessionUpdate[];
}

function scriptedAgent(options: AgentOptions = {}) {
  const seen = {
    initialize: 0,
    loaded: [] as string[],
    cancels: 0,
    prompts: [] as string[],
    promptBlocks: [] as acp.ContentBlock[][],
    cwd: '',
    mcpServers: [] as acp.McpServer[],
    capabilities: undefined as acp.ClientCapabilities | undefined,
    systemPrompt: undefined as acp.SystemPrompt | null | undefined,
    stopped: [] as string[],
    modes: [] as string[],
    settings: [] as string[],
    /** `_meta` of session/new. */
    newMeta: undefined as unknown,
    /** `_meta` of each session/resume. */
    resumed: [] as unknown[],
    /** Option selected for each permission request (null when cancelled). */
    selected: [] as (string | null)[],
  };
  let cancelled: (() => void) | null = null;
  /** The runner's side of the connection, once a session was opened. */
  let notifyClient: ((update: Record<string, unknown>) => Promise<void>) | null = null;
  let model = 'default';
  let effort = 'default';
  const toggles: Record<string, string> = { fast: 'off', ultracode: 'off' };
  let fastDescription = 'Faster responses on supported models';
  const toggle = (id: 'fast' | 'ultracode'): acp.SessionConfigOption => ({
    type: 'select',
    id,
    category: id === 'fast' ? 'speed' : 'model_config',
    name: id,
    ...(id === 'fast' ? { description: fastDescription } : {}),
    currentValue: toggles[id]!,
    options: ['off', 'on'].map((value) => ({ value, name: value })),
  });
  const rowEfforts = (values: string[]) =>
    (seen.capabilities?._meta as { jetbrains?: unknown } | undefined)?.jetbrains === undefined
      ? {}
      : {
          _meta: {
            jetbrains: {
              air: { version: 1, reasoningEfforts: { values, recommended: values[0] } },
            },
          },
        };
  const configOptions = (): acp.SessionConfigOption[] => [
    ...(options.agentOptions === true
      ? [...(model === 'reasoning' ? [toggle('fast')] : []), toggle('ultracode')]
      : []),
    {
      type: 'select',
      id: 'model',
      category: 'model',
      name: 'Model',
      currentValue: model,
      // Each row names its effort levels for a client that declared the AIR
      // extension (session-model.js `buildModelConfigOption`, adapter 0.119.2).
      options: [
        { value: 'default', name: 'Default', ...rowEfforts(['low']) },
        {
          value: 'reasoning',
          name: options.reasoningLabel ?? 'Reasoning',
          ...rowEfforts(['high', 'max']),
        },
      ],
    },
    {
      type: 'select',
      id: 'effort',
      category: 'thought_level',
      name: 'Effort',
      currentValue: effort,
      options: ['default', ...(model === 'default' ? ['low'] : ['high', 'max'])].map((value) => ({
        value,
        name: value,
      })),
    },
  ];
  const app = acp
    .agent({ name: 'scripted' })
    .onRequest(acp.methods.agent.initialize, ({ params }) => {
      seen.initialize += 1;
      seen.capabilities = params.clientCapabilities ?? undefined;
      return {
        protocolVersion: acp.PROTOCOL_VERSION,
        agentCapabilities: {
          loadSession: options.allowLoad === true,
          ...(options.mcp === true ? { mcpCapabilities: { http: true, sse: true } } : {}),
          ...(options.timeline === true ? { auth: { status: {} }, quota: {} } : {}),
          ...(options.systemPrompt === true || options.resume === true
            ? {
                sessionCapabilities: {
                  ...(options.systemPrompt === true ? { systemPrompt: {} } : {}),
                  ...(options.resume === true ? { resume: {} } : {}),
                },
              }
            : {}),
        },
        authMethods: [],
      };
    })
    .onRequest(acp.methods.agent.auth.status, () => ({
      state: 'authenticated',
      accounts: [
        {
          label: 'Claude Max',
          email: 'claude@example.test',
          active: true,
          _meta: { claudeCode: { plan: 'max' } },
        },
      ],
    }))
    .onRequest(acp.methods.agent.quota.status, () => ({
      pools: [
        { poolId: 'plan', meters: [{ meterId: 'five_hour', usedPercent: 12, window: 'PT5H' }] },
      ],
    }))
    .onRequest(
      '_session/async_task/stop',
      (input: unknown) => input as { sessionId: string; asyncTaskId: string },
      async ({ client, params }) => {
        seen.stopped.push(params.asyncTaskId);
        await client.notify(acp.methods.client.session.update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'async_task_state_update',
            asyncTaskId: params.asyncTaskId,
            state: 'stopped',
          },
        });
        return { stopped: true };
      },
    )
    .onRequest(acp.methods.agent.session.load, ({ params }) => {
      seen.loaded.push(params.sessionId);
      return {
        modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Manual' }] },
      };
    })
    .onRequest(acp.methods.agent.session.new, ({ params, client }) => {
      notifyClient = (update) =>
        client.notify<{ sessionId: string; update: Record<string, unknown> }>('session/update', {
          sessionId: 'acp-1',
          update,
        });
      if (options.failSessionNew === true) {
        throw acp.RequestError.authRequired();
      }
      seen.cwd = params.cwd;
      seen.newMeta = params._meta;
      seen.mcpServers = params.mcpServers;
      seen.systemPrompt = params.systemPrompt;
      const catalog = options.modes ?? 'auto-with-manual';
      if (catalog === 'absent') return { sessionId: 'acp-1' };
      if (catalog === 'adapter') {
        return {
          sessionId: 'acp-1',
          modes: {
            currentModeId: 'auto',
            availableModes: ['default', 'acceptEdits', 'plan', 'auto', 'bypassPermissions'].map(
              (id) => ({ id, name: id }),
            ),
          },
        };
      }
      return {
        sessionId: 'acp-1',
        ...(options.modelSettings === true ? { configOptions: configOptions() } : {}),
        modes: {
          currentModeId:
            catalog === 'already-manual' || catalog === 'manual-only' ? 'default' : 'auto',
          availableModes:
            catalog === 'no-manual'
              ? [{ id: 'auto', name: 'Auto' }]
              : catalog === 'manual-only'
                ? [{ id: 'default', name: 'Manual' }]
                : [
                    { id: 'auto', name: 'Auto' },
                    { id: 'default', name: 'Manual' },
                  ],
        },
      };
    })
    .onRequest(acp.methods.agent.session.setMode, async ({ params, client }) => {
      seen.modes.push(params.modeId);
      if (options.setModeFails === true) throw acp.RequestError.internalError();
      if (options.autoFallback !== undefined && params.modeId === 'auto') {
        await client.notify(acp.methods.client.session.update, {
          sessionId: params.sessionId,
          update: { sessionUpdate: 'current_mode_update', currentModeId: options.autoFallback },
        });
        return {};
      }
      if (options.setModeReports !== undefined) {
        await client.notify(acp.methods.client.session.update, {
          sessionId: params.sessionId,
          update: { sessionUpdate: 'current_mode_update', currentModeId: options.setModeReports },
        });
      }
      return {};
    })
    .onRequest(acp.methods.agent.session.resume, ({ params }) => {
      seen.resumed.push(params._meta);
      const failure = options.resumeFails;
      if (failure === 'always' || (failure === 'once' && seen.resumed.length === 1)) {
        throw acp.RequestError.internalError();
      }
      return {
        configOptions: configOptions(),
        modes: {
          currentModeId: failure === 'bypass' ? 'bypassPermissions' : 'default',
          availableModes: [{ id: 'default', name: 'Manual' }],
        },
      };
    })
    .onRequest(acp.methods.agent.session.setConfigOption, ({ params, client }) => {
      if (typeof params.value !== 'string') throw acp.RequestError.invalidParams();
      seen.settings.push(`${params.configId}=${params.value}`);
      if (params.configId === 'model') {
        model = params.value;
        effort = options.effortInEffect ?? 'default';
      } else if (params.configId === 'fast' || params.configId === 'ultracode') {
        toggles[params.configId] = params.value;
        const reason = options.fastRefusal;
        if (params.configId === 'fast' && params.value === 'on' && reason !== undefined) {
          // Claude Code reports later that it cannot serve fast mode.
          setTimeout(() => {
            toggles.fast = 'off';
            fastDescription = `Faster responses on supported models — ${reason}`;
            void client.notify(acp.methods.client.session.update, {
              sessionId: params.sessionId,
              update: { sessionUpdate: 'config_option_update', configOptions: configOptions() },
            });
          }, 5);
        }
      } else {
        effort = params.value;
      }
      return { configOptions: configOptions() };
    })
    .onNotification(acp.methods.agent.session.cancel, () => {
      seen.cancels += 1;
      cancelled?.();
    })
    .onRequest(acp.methods.agent.session.prompt, async ({ params, client }) => {
      seen.promptBlocks.push(params.prompt);
      const text = params.prompt.map((block) => (block.type === 'text' ? block.text : '')).join('');
      seen.prompts.push(text);
      if (options.promptError !== undefined) throw options.promptError;
      const update = (u: acp.SessionUpdate) =>
        client.notify(acp.methods.client.session.update, {
          sessionId: params.sessionId,
          update: u,
        });
      // The pinned adapter sends these through the raw wire method outside the SDK union.
      const taskUpdate = (update: Record<string, unknown>) =>
        client.notify<{ sessionId: string; update: Record<string, unknown> }>('session/update', {
          sessionId: params.sessionId,
          update,
        });
      if (options.replay !== undefined) {
        for (const recorded of options.replay) await update(recorded);
        return { stopReason: 'end_turn' as const };
      }
      if (options.mcp === true) {
        const server = seen.mcpServers.find((entry) => entry.name === 'fixture');
        if (server === undefined || !('command' in server))
          throw new Error('Missing stdio MCP server');
        await update({
          sessionUpdate: 'tool_call',
          toolCallId: 'ping-1',
          title: 'fixture: ping',
          rawInput: {},
          _meta: { claudeCode: { toolName: 'mcp__fixture__ping' } },
        });
        const child = spawn(server.command, server.args, {
          cwd: seen.cwd,
          env: Object.fromEntries(server.env.map(({ name, value }) => [name, value])),
          signal: AbortSignal.timeout(2000),
        });
        const closed: Promise<unknown[]> = once(child, 'close');
        child.stdin.end(
          [
            {
              id: 1,
              method: 'initialize',
              params: {
                protocolVersion: '2025-03-26',
                capabilities: {},
                clientInfo: { name: 'fixture-client', version: '1' },
              },
            },
            { method: 'notifications/initialized' },
            { id: 2, method: 'tools/list' },
            { id: 3, method: 'tools/call', params: { name: 'ping', arguments: {} } },
          ]
            .map((request) => JSON.stringify({ jsonrpc: '2.0', ...request }))
            .join('\n') + '\n',
        );
        const [stdout, [exit]] = await Promise.all([streamText(child.stdout), closed]);
        expect(exit).toBe(0);
        const replies = stdout
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line) as unknown);
        expect(replies[1]).toMatchObject({ result: { tools: [{ name: 'ping' }] } });
        const reply = replies[2] as { result: { content: { type: 'text'; text: string }[] } };
        await update({
          sessionUpdate: 'tool_call_update',
          toolCallId: 'ping-1',
          status: 'completed',
          content: reply.result.content.map((content) => ({ type: 'content', content })),
        });
        return { stopReason: 'end_turn' as const };
      }
      if (options.timeline === true) {
        const entry = {
          content: 'Write a note',
          priority: 'medium' as const,
          status: 'pending' as const,
        };
        await update({ sessionUpdate: 'plan', entries: [entry] });
        await update({
          sessionUpdate: 'plan_update',
          plan: {
            type: 'items',
            planId: 'todo-write',
            entries: [{ ...entry, status: 'in_progress' }],
          },
        });
        await update({
          sessionUpdate: 'tool_call',
          toolCallId: 'write-1',
          title: 'Preparing file…',
          kind: 'edit',
          status: 'in_progress',
          _meta: { claudeCode: { toolName: 'Write' } },
        });
        await update({
          sessionUpdate: 'tool_call_update',
          toolCallId: 'write-1',
          title: 'Write r5.md',
          rawInput: { file_path: '/data/workspace/r5.md' },
          locations: [{ path: '/data/workspace/r5.md' }],
        });
        await update({
          sessionUpdate: 'tool_call_update',
          toolCallId: 'write-1',
          status: 'completed',
          content: [
            {
              type: 'diff',
              path: '/data/workspace/r5.md',
              oldText: 'keep\nbefore\n',
              newText: 'keep\nafter\n',
            },
          ],
        });
        await update({
          sessionUpdate: 'tool_call',
          toolCallId: 'bash-bg',
          title: 'watch',
          kind: 'execute',
          rawInput: { command: 'watch', description: 'Watch files' },
          _meta: { claudeCode: { toolName: 'Bash' } },
        });
        await taskUpdate({
          sessionUpdate: 'async_task_spawned',
          asyncTaskId: 'watch-1',
          name: 'Shell',
          taskType: 'shell',
          description: 'Watch files',
          toolCallId: 'bash-bg',
          canStop: true,
        });
        await taskUpdate({
          sessionUpdate: 'async_task_progress',
          asyncTaskId: 'watch-1',
          summary: 'Watching files\nExtra output that the strip discards',
        });
        await update({
          sessionUpdate: 'tool_call_update',
          toolCallId: 'bash-bg',
          _meta: { terminal_output: { terminal_id: 'bash-bg', data: 'watch started\n' } },
        });
        await update({
          sessionUpdate: 'tool_call_update',
          toolCallId: 'bash-bg',
          status: 'completed',
        });
        await client.notify(acp.methods.client.quota.statusUpdate, {
          pools: [
            {
              poolId: 'seven_day_opus',
              label: 'Opus weekly',
              meters: [
                {
                  meterId: 'seven_day',
                  window: 'P7D',
                  usedPercent: 23,
                  resetsAt: '2026-12-19T13:00:00Z',
                  status: 'warning',
                },
              ],
            },
          ],
        });
        await update({ sessionUpdate: 'plan_removed', planId: 'todo-write' });
        return { stopReason: 'end_turn' as const };
      }
      if (options.exitPlan === true) {
        // EnterPlanMode was approved earlier in the turn.
        await update({ sessionUpdate: 'current_mode_update', currentModeId: 'plan' });
        const permission = await client.request(acp.methods.client.session.requestPermission, {
          sessionId: params.sessionId,
          toolCall: {
            toolCallId: 'exit-plan-1',
            title: 'Ready to code?',
            kind: 'switch_mode',
            rawInput: { plan: '1. Write hello.txt' },
          },
          options: ADAPTER_EXIT_PLAN_OPTIONS,
        });
        const selected =
          permission.outcome.outcome === 'selected' ? permission.outcome.optionId : null;
        seen.selected.push(selected);
        const mode = selected === null ? undefined : ADAPTER_EXIT_PLAN_MODES[selected];
        if (mode !== undefined) {
          await update({ sessionUpdate: 'current_mode_update', currentModeId: mode });
        }
        // Claude Code goes on in the new mode until the turn ends or is cancelled.
        const wasCancelled = await Promise.race([
          new Promise<boolean>((resolve) => {
            cancelled = () => {
              resolve(true);
            };
          }),
          new Promise<boolean>((resolve) => {
            setTimeout(() => {
              resolve(false);
            }, 100);
          }),
        ]);
        return {
          stopReason:
            wasCancelled || selected === 'reject' ? ('cancelled' as const) : ('end_turn' as const),
        };
      }
      if (options.modesThenEnd !== undefined) {
        for (const mode of options.modesThenEnd) {
          await update({ sessionUpdate: 'current_mode_update', currentModeId: mode });
        }
        return { stopReason: 'end_turn' as const };
      }
      if (options.modeDuringTurn !== undefined) {
        await update({
          sessionUpdate: 'current_mode_update',
          currentModeId: options.modeDuringTurn,
        });
        await new Promise<void>((resolve) => {
          cancelled = resolve;
        });
        return { stopReason: 'cancelled' as const };
      }
      if (options.waitForCancel === true) {
        await update({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Working' },
        });
        await new Promise<void>((resolve) => {
          cancelled = resolve;
        });
        return { stopReason: 'cancelled' as const, usage: options.promptUsage as acp.Usage };
      }
      if (options.promptUsage !== undefined) {
        return { stopReason: 'end_turn' as const, usage: options.promptUsage as acp.Usage };
      }
      await update({
        sessionUpdate: 'agent_thought_chunk',
        content: { type: 'text', text: 'Plan.' },
      });
      await update({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Let me ' },
      });
      await update({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'look.' },
      });
      await update({
        sessionUpdate: 'tool_call',
        toolCallId: 'read-1',
        title: 'Read README.md',
        kind: 'read',
        status: 'in_progress',
        rawInput: { file_path: 'README.md' },
      });
      await update({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'read-1',
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: '# demo' } }],
      });
      if (options.stopWithOpenTool !== undefined) {
        await update({
          sessionUpdate: 'tool_call',
          toolCallId: 'bash-1',
          title: 'Run a command',
          kind: 'execute',
          status: 'in_progress',
        });
        return { stopReason: options.stopWithOpenTool };
      }
      const permission = await client.request(acp.methods.client.session.requestPermission, {
        sessionId: params.sessionId,
        toolCall: {
          toolCallId: 'bash-1',
          title: 'Run `touch hello.txt`',
          kind: 'execute',
          rawInput: { command: 'touch hello.txt' },
        },
        options: [
          { optionId: 'allow-once', name: 'Allow', kind: 'allow_once' },
          { optionId: 'allow-always', name: 'Always allow', kind: 'allow_always' },
          { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
        ],
      });
      const allowed =
        permission.outcome.outcome === 'selected' &&
        permission.outcome.optionId.startsWith('allow');
      await update({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'bash-1',
        status: allowed ? 'completed' : 'failed',
        rawOutput: allowed ? 'done' : 'denied by user',
      });
      await update({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: allowed ? 'Created it.' : 'Skipped.' },
      });
      return { stopReason: 'end_turn' as const };
    });
  /** Sends a background task update outside a turn (raw wire method, as the adapter does). */
  const taskUpdate = async (update: Record<string, unknown>) => {
    if (notifyClient === null) throw new Error('No session yet');
    await notifyClient(update);
  };
  return { app, seen, taskUpdate };
}

async function runTurn(
  agent: ReturnType<typeof scriptedAgent>,
  answer: (request: PermissionRequest) => Promise<PermissionDecision>,
  controller = new AbortController(),
  attachments?: readonly DriverAttachment[],
) {
  const driver = new ClaudeCodeDriver({ connect: () => ({ target: agent.app, process: null }) });
  const events: DriverEvent[] = [];
  const session = await driver.startSession({
    sessionId: 's',
    workdir: '/data/workspace',
    log: createLogger('silent'),
    emit: (event) => events.push(event),
  });
  const requests: PermissionRequest[] = [];
  const result = session.runTurn({
    turnId: 't-1',
    text: 'create hello.txt containing hello',
    attachments,
    signal: controller.signal,
    emit: (event) => events.push(event),
    requestPermission: (request) => {
      requests.push(request);
      return answer(request);
    },
  });
  return { result, events, requests, session };
}

/**
 * A PNG of the given dimensions: signature, IHDR, then filler up to `size`.
 * Only the header is valid, which is all the driver reads.
 */
function pngBytes(size: number, width = 1, height = 1): Buffer {
  const bytes = Buffer.alloc(Math.max(size, 33), 0x41);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes);
  bytes.writeUInt32BE(13, 8);
  bytes.write('IHDR', 12, 'ascii');
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes;
}

/** Writes files and runs several turns in one Claude Code session. */
async function inlineSession() {
  const dir = await mkdtemp(join(tmpdir(), 'orch-acp-files-'));
  const agent = scriptedAgent();
  const driver = new ClaudeCodeDriver({ connect: () => ({ target: agent.app, process: null }) });
  const session = await driver.startSession({
    sessionId: 's',
    workdir: '/data/workspace',
    log: createLogger('silent'),
  });
  let files = 0;
  return {
    file: async (mediaType: string, bytes: Buffer): Promise<DriverAttachment> => {
      files += 1;
      const path = join(dir, String(files));
      await writeFile(path, bytes);
      return { id: randomUUID(), path, name: `file-${files}`, mediaType, size: bytes.length };
    },
    /** Runs a turn and returns the type of each attachment block it sent. */
    turn: async (attachments: readonly DriverAttachment[]): Promise<string[]> => {
      await session.runTurn({
        turnId: `t-${agent.seen.promptBlocks.length + 1}`,
        text: 'create hello.txt containing hello',
        attachments,
        signal: new AbortController().signal,
        emit: () => undefined,
        requestPermission: () => Promise.resolve({ decision: 'deny', optionId: null }),
      });
      return (agent.seen.promptBlocks.at(-1) ?? [])
        .filter(({ type }) => type !== 'text')
        .map(({ type }) => type);
    },
    close: async (): Promise<void> => {
      await session.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

describe('ClaudeCodeDriver (ACP, scripted agent)', () => {
  it('stores the native session id and loads it with a new adapter process', async () => {
    const first = scriptedAgent();
    const second = scriptedAgent({ allowLoad: true, failSessionNew: true });
    const adapters = [first, second];
    const driver = new ClaudeCodeDriver({
      connect: () => ({ target: adapters.shift()!.app, process: null }),
    });
    let id: string | undefined;
    const context = {
      sessionId: 's',
      workdir: '/w',
      log: createLogger('silent'),
    };
    const saveId = (value: string): Promise<void> => {
      id = value;
      return Promise.resolve();
    };
    const started = await driver.startSession({
      ...context,
      conversation: { id, directory: '/state', saveId },
    });
    await started.close();
    expect(id).toBe('acp-1');
    const resumed = await driver.startSession({
      ...context,
      conversation: { id, directory: '/state', saveId },
    });
    await resumed.close();
    expect(second.seen.loaded).toEqual(['acp-1']);
  });

  it('links attachments that exceed the inline file or prompt budgets', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'orch-acp-files-'));
    const kib = 1024;
    const mib = kib * kib;
    const files = [
      { mediaType: 'image/png', size: 4 * mib, expected: 'resource_link' },
      { mediaType: 'application/pdf', size: 4 * mib, expected: 'resource_link' },
      { mediaType: 'text/plain', size: 3 * mib, expected: 'resource_link' },
      { mediaType: 'text/plain', size: 32 * kib, expected: 'resource' },
      { mediaType: 'text/plain', size: 32 * kib, expected: 'resource' },
      { mediaType: 'text/plain', size: 32 * kib, expected: 'resource_link' },
      { mediaType: 'image/png', size: 3 * mib, expected: 'image' },
      { mediaType: 'image/png', size: 3 * mib, expected: 'image' },
      { mediaType: 'image/png', size: 3 * mib, expected: 'image' },
      { mediaType: 'image/png', size: 3 * mib, expected: 'resource_link' },
    ];
    try {
      const attachments = await Promise.all(
        files.map(async ({ mediaType, size }, index) => {
          const extension =
            mediaType === 'image/png' ? '.png' : mediaType === 'application/pdf' ? '.pdf' : '';
          const path = join(dir, `${index}${extension}`);
          await writeFile(
            path,
            mediaType === 'image/png' ? pngBytes(size) : Buffer.alloc(size, 0x41),
          );
          return { id: randomUUID(), path, name: `file-${index}`, mediaType, size };
        }),
      );
      const agent = scriptedAgent();
      const run = await runTurn(
        agent,
        () => Promise.resolve({ decision: 'deny', optionId: null }),
        undefined,
        attachments,
      );
      try {
        await run.result;
        const blocks = agent.seen.promptBlocks[0]?.filter(({ type }) => type !== 'text');
        expect(blocks?.map(({ type }) => type)).toEqual(files.map(({ expected }) => expected));
        expect(blocks?.[0]).toMatchObject({ uri: pathToFileURL(join(dir, '0.png')).href });
        expect(blocks?.[1]).toMatchObject({ uri: pathToFileURL(join(dir, '1.pdf')).href });
        expect(blocks?.[9]).toMatchObject({ uri: pathToFileURL(join(dir, '9.png')).href });
      } finally {
        await run.session.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('passes images, embedded resources and local resource links over ACP', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'orch-acp-files-'));
    try {
      const bytes = Buffer.from([0x41, 0x80, 0xff]);
      const png = pngBytes(0);
      const attachments = await Promise.all(
        ['image/png', 'text/plain', 'application/zip'].map(async (mediaType, index) => {
          const path = join(dir, String(index));
          const content = mediaType === 'image/png' ? png : bytes;
          await writeFile(path, content);
          return {
            id: randomUUID(),
            path,
            name: `file-${index}`,
            mediaType,
            size: content.length,
          };
        }),
      );
      const agent = scriptedAgent();
      const run = await runTurn(
        agent,
        () => Promise.resolve({ decision: 'deny', optionId: null }),
        undefined,
        attachments,
      );
      try {
        await run.result;
        const [image, text, archive] = attachments;
        expect(agent.seen.promptBlocks[0]?.filter(({ type }) => type !== 'text')).toEqual([
          {
            type: 'image',
            data: png.toString('base64'),
            mimeType: 'image/png',
            uri: pathToFileURL(image!.path).href,
          },
          {
            type: 'resource',
            resource: {
              blob: bytes.toString('base64'),
              mimeType: 'text/plain',
              uri: pathToFileURL(text!.path).href,
            },
          },
          {
            type: 'resource_link',
            name: archive!.name,
            size: bytes.length,
            mimeType: 'application/zip',
            uri: pathToFileURL(archive!.path).href,
          },
        ]);
      } finally {
        await run.session.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('links attachments once the session inline total is reached, even within the prompt budget', async () => {
    const mib = 1024 * 1024;
    const run = await inlineSession();
    try {
      const big = () => run.file('image/png', pngBytes(3 * mib));
      expect(await run.turn([await big(), await big(), await big()])).toEqual([
        'image',
        'image',
        'image',
      ]);
      // A fresh prompt budget, but 3 MiB left for the whole session.
      expect(await run.turn([await big()])).toEqual(['image']);
      const small = [
        await run.file('image/png', pngBytes(64)),
        await run.file('text/plain', Buffer.from('hello')),
      ];
      expect(await run.turn(small)).toEqual(['resource_link', 'resource_link']);
    } finally {
      await run.close();
    }
    // Another session starts a new conversation with a full budget.
    const fresh = await inlineSession();
    try {
      expect(await fresh.turn([await fresh.file('image/png', pngBytes(64))])).toEqual(['image']);
    } finally {
      await fresh.close();
    }
  });

  it('embeds at most 20 image and PDF blocks per session', async () => {
    const run = await inlineSession();
    try {
      const images = await Promise.all(
        Array.from({ length: 10 }, () => run.file('image/png', pngBytes(64))),
      );
      expect(await run.turn(images)).toEqual(Array(10).fill('image'));
      const pdfs = await Promise.all(
        Array.from({ length: 10 }, () => run.file('application/pdf', Buffer.from('%PDF-1.7'))),
      );
      expect(await run.turn(pdfs)).toEqual(Array(10).fill('resource'));
      const last = [
        await run.file('image/png', pngBytes(64)),
        await run.file('application/pdf', Buffer.from('%PDF-1.7')),
        await run.file('text/plain', Buffer.from('still embedded')),
      ];
      expect(await run.turn(last)).toEqual(['resource_link', 'resource_link', 'resource']);
    } finally {
      await run.close();
    }
  });

  it('links images it cannot measure or larger than 8000 pixels on a side', async () => {
    const run = await inlineSession();
    try {
      const jpeg = Buffer.from([
        ...[0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08],
        ...[0x00, 0x10, 0x00, 0x20], // 32 x 16
        ...Array<number>(12).fill(0),
      ]);
      const files = [
        await run.file('image/png', pngBytes(64, 8001, 10)),
        await run.file('image/png', pngBytes(64, 10, 8001)),
        await run.file('image/png', pngBytes(64, 8000, 8000)),
        await run.file('image/jpeg', pngBytes(64)),
        await run.file('image/png', Buffer.alloc(64, 0x41)),
        await run.file('image/jpg', jpeg),
      ];
      expect(await run.turn(files)).toEqual([
        'resource_link',
        'resource_link',
        'image',
        'resource_link',
        'resource_link',
        'image',
      ]);
    } finally {
      await run.close();
    }
  });

  it('maps pinned plan operations, late tool details, async tasks, and quota', async () => {
    const agent = scriptedAgent({ timeline: true });
    const run = await runTurn(agent, () => Promise.resolve({ decision: 'allow', optionId: null }));
    try {
      await run.result;
      expect(agent.seen.capabilities).toMatchObject({
        plan: {},
        _meta: { jetbrains: { air: { capabilities: ['asyncTasks', 'backgroundSubagents'] } } },
      });
      const events = (type: DriverEvent['type']) =>
        run.events.filter((event) => event.type === type);
      expect(events('plan.updated').map((event) => event.payload)).toMatchObject([
        { turnId: 't-1', planId: 'plan', entries: [{ status: 'pending', priority: 'medium' }] },
        { turnId: 't-1', planId: 'todo-write', entries: [{ status: 'in_progress' }] },
        { turnId: 't-1', planId: 'todo-write', entries: [] },
      ]);
      expect(events('tool.call')).toMatchObject([
        { payload: { name: 'Write', title: 'Preparing file…', kind: 'edit' } },
        { payload: { name: 'Bash', command: 'watch', description: 'Watch files' } },
      ]);
      expect(events('tool.updated')).toMatchObject([
        {
          payload: {
            toolCallId: 'write-1',
            title: 'Write r5.md',
            paths: [{ path: '/data/workspace/r5.md', line: null }],
          },
        },
      ]);
      expect(events('tool.result')).toMatchObject([
        { payload: { files: [{ path: '/data/workspace/r5.md', added: 1, removed: 1 }] } },
        { payload: { output: 'watch started\n', status: 'completed' } },
      ]);
      expect(events('tool.result')[1]?.payload).not.toHaveProperty('exitCode');
      expect(events('task.started')).toMatchObject([
        {
          payload: {
            taskId: 'watch-1',
            turnId: 't-1',
            toolCallId: 'bash-bg',
            command: 'watch',
            canStop: true,
          },
        },
      ]);
      expect(events('task.updated')).toMatchObject([{ payload: { summary: 'Watching files' } }]);
      await run.session.stopTask?.('watch-1');
      expect(agent.seen.stopped).toEqual(['watch-1']);
      expect(events('task.ended')).toMatchObject([
        { payload: { taskId: 'watch-1', status: 'stopped' } },
      ]);
      expect(events('usage.updated').at(-1)?.payload).toMatchObject({
        driver: 'claude-code',
        accountLabel: 'claude@example.test',
        planLabel: 'max',
        meters: [
          {
            meterId: 'seven_day_opus/seven_day',
            model: 'Opus',
            windowSeconds: 604800,
            usedPercent: 23,
            resetsAt: '2026-12-19T13:00:00.000Z',
            status: 'warning',
          },
        ],
      });
    } finally {
      await run.session.close();
    }
  });

  it.each([true, false])(
    'appends the session instructions for a mounted account only when ACP supports them (%s)',
    async (systemPrompt) => {
      const agent = scriptedAgent({ systemPrompt });
      const driver = new ClaudeCodeDriver({
        configDir: '/account',
        connect: () => ({ target: agent.app, process: null }),
      });
      const browserInstructions = 'Run orch-browser --help for the live browser.';
      const markdown = 'Run orch-worker --help to manage workers.';
      const session = await driver.startSession({
        sessionId: 's',
        workdir: '/w',
        log: createLogger('silent'),
        browserInstructions,
        instructions: { home: '/session/home', markdown },
      });
      try {
        expect(agent.seen.systemPrompt).toEqual(
          systemPrompt
            ? {
                mode: 'append',
                content: [{ type: 'text', text: `${browserInstructions}\n\n${markdown}` }],
              }
            : undefined,
        );
      } finally {
        await session.close();
      }
    },
  );

  it('uses the ACP model and thought-level selects while keeping Manual mode', async () => {
    const agent = scriptedAgent({ modelSettings: true });
    const driver = new ClaudeCodeDriver({ connect: () => ({ target: agent.app, process: null }) });
    const session = await driver.startSession({
      sessionId: 's',
      workdir: '/w',
      log: createLogger('silent'),
    });
    try {
      const windows = ['200k', '500k', '1m'];
      expect(session.modelCatalog?.()).toEqual({
        currentModelId: 'default',
        models: [
          {
            id: 'default',
            label: 'Default',
            isDefault: true,
            supportedEfforts: ['low'],
            // The current model: the adapter offers it neither fast mode nor Ultracode.
            supportedOptions: { fastMode: false, ultracode: false, autoCompactWindows: windows },
          },
          {
            id: 'reasoning',
            label: 'Reasoning',
            isDefault: false,
            // Named on its row, before it was ever selected; its fast mode and
            // Ultracode are not known until it is (left out, not `false`).
            supportedEfforts: ['high'],
            supportedOptions: { autoCompactWindows: windows },
          },
        ],
      });
      await expect(session.configure?.({ model: 'reasoning', effort: 'low' })).rejects.toThrow(
        'thought_level',
      );
      expect(session.modelCatalog?.()?.currentModelId).toBe('default');
      await session.configure?.({ model: 'reasoning', effort: 'high' });
      expect(agent.seen.settings).toEqual([
        'model=reasoning',
        'model=default',
        'model=reasoning',
        'effort=high',
      ]);
      expect(session.modelCatalog?.()?.models[1]?.supportedEfforts).toEqual(['high']);
      await session.configure?.({ model: null, effort: null });
      expect(session.modelCatalog?.()?.currentModelId).toBe('default');
      expect(agent.seen.modes).toEqual(['default']);
    } finally {
      await session.close();
    }
  });

  it('takes an effort option that shows the level in effect after a model switch', async () => {
    const agent = scriptedAgent({ modelSettings: true, effortInEffect: 'high' });
    const driver = new ClaudeCodeDriver({ connect: () => ({ target: agent.app, process: null }) });
    const session = await driver.startSession({
      sessionId: 's',
      workdir: '/w',
      log: createLogger('silent'),
    });
    try {
      // The level asked for is the one in effect: nothing more to send.
      await session.configure?.({ model: 'reasoning', effort: 'high' });
      expect(agent.seen.settings).toEqual(['model=reasoning']);
      // "Default" is still asked for by name, and the adapter answers it.
      agent.seen.settings.length = 0;
      await session.configure?.({ model: null, effort: null });
      expect(agent.seen.settings).toEqual(['model=default', 'effort=default']);
      // A level the new model lacks is refused, and the previous pair restored.
      agent.seen.settings.length = 0;
      await expect(session.configure?.({ model: 'reasoning', effort: 'low' })).rejects.toThrow(
        'thought_level',
      );
      expect(session.modelCatalog?.()?.currentModelId).toBe('default');
    } finally {
      await session.close();
    }
  });

  it('applies fast mode and Ultracode through the adapter options, refusing what a model lacks', async () => {
    const agent = scriptedAgent({ modelSettings: true, agentOptions: true });
    const driver = new ClaudeCodeDriver({ connect: () => ({ target: agent.app, process: null }) });
    const session = await driver.startSession({
      sessionId: 's',
      workdir: '/w',
      log: createLogger('silent'),
    });
    const windows = ['200k', '500k', '1m'];
    try {
      // Learned for the current model only: no fast mode on Default.
      expect(session.modelCatalog?.()?.models[0]?.supportedOptions).toEqual({
        fastMode: false,
        ultracode: true,
        autoCompactWindows: windows,
      });
      // Refused by name, so the runtime can apply the rest without it.
      const refusal = await session
        .configure?.({ model: null, effort: null, agentOptions: { fastMode: true } })
        .then(
          () => null,
          (error: unknown) => error,
        );
      expect(refusal).toBeInstanceOf(AgentOptionsRefusedError);
      expect(refusal).toMatchObject({
        names: ['fastMode'],
        message: 'Claude Code does not offer fast mode for Default',
      });
      // Not known before the model was selected: left out, so the catalog
      // keeps what a probe read, else offers the driver's table.
      expect(session.modelCatalog?.()?.models[1]?.supportedOptions).toEqual({
        autoCompactWindows: windows,
      });
      await session.configure?.({
        model: 'reasoning',
        effort: null,
        agentOptions: { fastMode: true, ultracode: true },
      });
      expect(agent.seen.settings).toEqual(['model=reasoning', 'ultracode=on', 'fast=on']);
      expect(session.modelCatalog?.()?.models[1]?.supportedOptions).toEqual({
        fastMode: true,
        ultracode: true,
        autoCompactWindows: windows,
      });
      // Back to Default: fast mode does not exist there, so nothing to turn off.
      agent.seen.settings.length = 0;
      await session.configure?.({ model: null, effort: null });
      expect(agent.seen.settings).toEqual(['model=default', 'ultracode=off']);
      expect(agent.seen.newMeta).toBeUndefined();
    } finally {
      await session.close();
    }
  });

  it('starts with the auto-compact window and resumes the session to change it', async () => {
    const agent = scriptedAgent({ modelSettings: true, resume: true });
    const driver = new ClaudeCodeDriver({ connect: () => ({ target: agent.app, process: null }) });
    const session = await driver.startSession({
      sessionId: 's',
      workdir: '/w',
      log: createLogger('silent'),
      settings: { model: null, effort: null, agentOptions: { autoCompactWindow: '500k' } },
    });
    const meta = (tokens: number) => ({
      claudeCode: {
        options: { settings: { autoCompactEnabled: true, autoCompactWindow: tokens } },
      },
    });
    try {
      expect(agent.seen.newMeta).toEqual(meta(500_000));
      await session.configure?.({
        model: null,
        effort: null,
        agentOptions: { autoCompactWindow: '500k' },
      });
      expect(agent.seen.resumed).toEqual([]);
      await session.configure?.({
        model: null,
        effort: null,
        agentOptions: { autoCompactWindow: '1m' },
      });
      // Back to Claude Code's own window: resumed without the setting.
      await session.configure?.({ model: null, effort: null });
      expect(agent.seen.resumed).toEqual([meta(1_000_000), undefined]);
      expect(agent.seen.modes).toEqual(['default']);
    } finally {
      await session.close();
    }
  });

  it('refuses to change the window when the adapter cannot resume sessions', async () => {
    const agent = scriptedAgent({ modelSettings: true });
    const driver = new ClaudeCodeDriver({ connect: () => ({ target: agent.app, process: null }) });
    const session = await driver.startSession({
      sessionId: 's',
      workdir: '/w',
      log: createLogger('silent'),
    });
    try {
      await expect(
        session.configure?.({
          model: null,
          effort: null,
          agentOptions: { autoCompactWindow: '200k' },
        }),
      ).rejects.toThrow('cannot change the auto-compact window of a running session');
    } finally {
      await session.close();
    }
  });

  it('restores the toggles when a later step of the selection fails', async () => {
    const agent = scriptedAgent({ modelSettings: true, agentOptions: true });
    const driver = new ClaudeCodeDriver({ connect: () => ({ target: agent.app, process: null }) });
    const session = await driver.startSession({
      sessionId: 's',
      workdir: '/w',
      log: createLogger('silent'),
    });
    try {
      await expect(
        session.configure?.({ model: null, effort: 'xhigh', agentOptions: { ultracode: true } }),
      ).rejects.toThrow('thought_level');
      expect(agent.seen.settings).toEqual(['ultracode=on', 'ultracode=off']);
    } finally {
      await session.close();
    }
  });

  it.each([
    ['once', 'Claude Code did not change the auto-compact window', false],
    ['always', 'could not restart after a failed auto-compact window change', true],
    ['bypass', 'permission mode', true],
  ] as const)(
    'reopens the session as it was when a window change fails (%s)',
    async (resumeFails, message, fatal) => {
      const agent = scriptedAgent({ modelSettings: true, resume: true, resumeFails });
      const driver = new ClaudeCodeDriver({
        connect: () => ({ target: agent.app, process: null }),
      });
      const session = await driver.startSession({
        sessionId: 's',
        workdir: '/w',
        log: createLogger('silent'),
      });
      try {
        const change = session.configure?.({
          model: null,
          effort: null,
          agentOptions: { autoCompactWindow: '200k' },
        });
        await expect(change).rejects.toThrow(message);
        await expect(change).rejects.toSatisfy(
          (error) => error instanceof FatalDriverError === fatal,
        );
        if (resumeFails === 'once') {
          // Retried with the settings it had: none.
          expect(agent.seen.resumed).toHaveLength(2);
          expect(agent.seen.resumed[1]).toBeUndefined();
        }
      } finally {
        await session.close();
      }
    },
  );

  it('puts the previous window back when a later step of the same change fails', async () => {
    const agent = scriptedAgent({ modelSettings: true, resume: true });
    const driver = new ClaudeCodeDriver({ connect: () => ({ target: agent.app, process: null }) });
    const session = await driver.startSession({
      sessionId: 's',
      workdir: '/w',
      log: createLogger('silent'),
    });
    try {
      await expect(
        session.configure?.({
          model: null,
          effort: 'xhigh',
          agentOptions: { autoCompactWindow: '500k' },
        }),
      ).rejects.toThrow('thought_level');
      // Resumed with 500k, then back with Claude Code's own window.
      expect(agent.seen.resumed).toHaveLength(2);
      expect(agent.seen.resumed[1]).toBeUndefined();
      // The window is not changed again by a later selection without one.
      await session.configure?.({ model: null, effort: null });
      expect(agent.seen.resumed).toHaveLength(2);
    } finally {
      await session.close();
    }
  });

  it('refuses to change the window while a background task runs', async () => {
    const agent = scriptedAgent({ modelSettings: true, resume: true });
    const driver = new ClaudeCodeDriver({ connect: () => ({ target: agent.app, process: null }) });
    const session = await driver.startSession({
      sessionId: 's',
      workdir: '/w',
      log: createLogger('silent'),
      emit: () => undefined,
    });
    try {
      await agent.taskUpdate({
        sessionUpdate: 'async_task_spawned',
        asyncTaskId: 'task-1',
        name: 'watch',
        taskType: 'shell',
        canStop: true,
      });
      await expect(
        session.configure?.({
          model: null,
          effort: null,
          agentOptions: { autoCompactWindow: '200k' },
        }),
      ).rejects.toThrow('Stop the background tasks');
      expect(agent.seen.resumed).toEqual([]);
    } finally {
      await session.close();
    }
  });

  it('refuses a window on Haiku by name and goes back to its own, whatever the catalog offered', async () => {
    const agent = scriptedAgent({ modelSettings: true, resume: true, reasoningLabel: 'Haiku 4.5' });
    const driver = new ClaudeCodeDriver({ connect: () => ({ target: agent.app, process: null }) });
    // Created from a catalog that did not say what the model takes: the
    // session opens with the window before the model is known by its row.
    const settings = {
      model: 'reasoning',
      effort: null,
      agentOptions: { autoCompactWindow: '500k' as const },
    };
    const session = await driver.startSession({
      sessionId: 's',
      workdir: '/w',
      log: createLogger('silent'),
      settings,
    });
    try {
      const refusal = await session.configure?.(settings).then(
        () => null,
        (error: unknown) => error,
      );
      expect(refusal).toBeInstanceOf(AgentOptionsRefusedError);
      expect(refusal).toMatchObject({
        names: ['autoCompactWindow'],
        message: 'Claude Code does not change the auto-compact window of Haiku 4.5',
      });
      // What the runtime then applies: the model, on Claude Code's own window.
      await session.configure?.({ model: 'reasoning', effort: null });
      expect(agent.seen.resumed).toEqual([undefined]);
      expect(session.modelCatalog?.()?.currentModelId).toBe('reasoning');
    } finally {
      await session.close();
    }
  });

  it('drops the window on a model change to Haiku: refused by name, then the model without it', async () => {
    const agent = scriptedAgent({ modelSettings: true, resume: true, reasoningLabel: 'Haiku 4.5' });
    const driver = new ClaudeCodeDriver({ connect: () => ({ target: agent.app, process: null }) });
    const window = { autoCompactWindow: '1m' as const };
    // Running on the default model with a window of 1M.
    const session = await driver.startSession({
      sessionId: 's',
      workdir: '/w',
      log: createLogger('silent'),
      settings: { model: null, effort: null, agentOptions: window },
    });
    try {
      await session.configure?.({ model: null, effort: null, agentOptions: window });
      agent.seen.settings.length = 0;
      // The change carries the window (a catalog that did not know the model).
      await expect(
        session.configure?.({ model: 'reasoning', effort: null, agentOptions: window }),
      ).rejects.toMatchObject({
        names: ['autoCompactWindow'],
        message: 'Claude Code does not change the auto-compact window of Haiku 4.5',
      });
      // Refused before anything changed: nothing to restore.
      expect(agent.seen.settings).toEqual([]);
      expect(agent.seen.resumed).toEqual([]);
      // The runtime then applies the change without it: Haiku, on its own window.
      await session.configure?.({ model: 'reasoning', effort: null });
      expect(agent.seen.resumed).toEqual([undefined]);
      expect(agent.seen.settings).toEqual(['model=reasoning']);
      expect(session.modelCatalog?.()?.currentModelId).toBe('reasoning');
    } finally {
      await session.close();
    }
  });

  it('refuses Ultracode and fast mode by name on a model without them, and then keeps the model', async () => {
    // No `agentOptions`: the adapter offers this model neither option.
    const agent = scriptedAgent({ modelSettings: true });
    const driver = new ClaudeCodeDriver({ connect: () => ({ target: agent.app, process: null }) });
    const session = await driver.startSession({
      sessionId: 's',
      workdir: '/w',
      log: createLogger('silent'),
    });
    try {
      for (const [agentOptions, names, message] of [
        [{ ultracode: true }, ['ultracode'], 'Claude Code does not offer Ultracode for Reasoning'],
        [{ fastMode: true }, ['fastMode'], 'Claude Code does not offer fast mode for Reasoning'],
      ] as const) {
        await expect(
          session.configure?.({ model: 'reasoning', effort: 'high', agentOptions }),
        ).rejects.toMatchObject({ names, message });
        // The driver put back what it ran before the refusal.
        expect(session.modelCatalog?.()?.currentModelId).toBe('default');
      }
      // What the runtime applies next: the same selection without the option.
      await session.configure?.({ model: 'reasoning', effort: 'high' });
      expect(session.modelCatalog?.()?.currentModelId).toBe('reasoning');
      expect(session.modelCatalog?.()?.models[1]?.supportedOptions).toMatchObject({
        fastMode: false,
        ultracode: false,
      });
    } finally {
      await session.close();
    }
  });

  it('opens without a window a session on a model whose id names a fixed one', async () => {
    const agent = scriptedAgent({ modelSettings: true, resume: true });
    const driver = new ClaudeCodeDriver({ connect: () => ({ target: agent.app, process: null }) });
    const session = await driver.startSession({
      sessionId: 's',
      workdir: '/w',
      log: createLogger('silent'),
      settings: {
        model: 'claude-haiku-4-5-20251001',
        effort: null,
        agentOptions: { autoCompactWindow: '1m' },
      },
    });
    try {
      expect(agent.seen.newMeta).toBeUndefined();
    } finally {
      await session.close();
    }
  });

  it('offers no window choice on Opus 4.5 and Haiku', async () => {
    const agent = scriptedAgent({ modelSettings: true, reasoningLabel: 'Opus 4.5' });
    const driver = new ClaudeCodeDriver({ connect: () => ({ target: agent.app, process: null }) });
    const session = await driver.startSession({
      sessionId: 's',
      workdir: '/w',
      log: createLogger('silent'),
    });
    try {
      // Said, not left out: only "Auto" (the switches wait for a selection).
      expect(session.modelCatalog?.()?.models[1]?.supportedOptions).toEqual({
        autoCompactWindows: [],
      });
    } finally {
      await session.close();
    }
  });

  it('stays quiet when fast mode goes away with the model or turns off without a reason', async () => {
    const agent = scriptedAgent({ modelSettings: true, agentOptions: true, fastRefusal: '' });
    const driver = new ClaudeCodeDriver({ connect: () => ({ target: agent.app, process: null }) });
    const events: DriverSessionEvent[] = [];
    const session = await driver.startSession({
      sessionId: 's',
      workdir: '/w',
      log: createLogger('silent'),
      emit: (event) => events.push(event),
    });
    try {
      await session.configure?.({
        model: 'reasoning',
        effort: null,
        agentOptions: { fastMode: true },
      });
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(events.filter((event) => event.type === 'agent.error')).toEqual([]);
    } finally {
      await session.close();
    }
  });

  it('tells the user when Claude Code turns fast mode off on its own', async () => {
    const agent = scriptedAgent({
      modelSettings: true,
      agentOptions: true,
      fastRefusal: 'not available on this API provider',
    });
    const driver = new ClaudeCodeDriver({ connect: () => ({ target: agent.app, process: null }) });
    const events: DriverSessionEvent[] = [];
    const refused: (readonly string[])[] = [];
    const session = await driver.startSession({
      sessionId: 's',
      workdir: '/w',
      log: createLogger('silent'),
      emit: (event) => events.push(event),
      onAgentOptionsRefused: (names) => refused.push(names),
    });
    try {
      await session.configure?.({
        model: 'reasoning',
        effort: null,
        agentOptions: { fastMode: true },
      });
      await vi.waitFor(() => {
        expect(events.filter((event) => event.type === 'agent.error')).toEqual([
          {
            type: 'agent.error',
            payload: {
              turnId: null,
              fatal: false,
              code: 'agent_option_refused',
              message: 'Claude Code turned fast mode off: not available on this API provider',
            },
          },
        ]);
      });
      // The runtime records it, so a new driver does not ask for it again.
      expect(refused).toEqual([['fastMode']]);
    } finally {
      await session.close();
    }
  });

  it('maps streaming, tool calls and an allowed permission to protocol events', async () => {
    const agent = scriptedAgent();
    const run = await runTurn(agent, (request) =>
      Promise.resolve({ decision: 'allow', optionId: request.options[0]!.optionId }),
    );
    await expect(run.result).resolves.toEqual({ stopReason: 'end_turn', usage: null });
    expect(agent.seen.initialize).toBe(1);
    expect(agent.seen.cwd).toBe('/data/workspace');
    expect(agent.seen.modes).toEqual(['default']);
    expect(agent.seen.prompts).toEqual(['create hello.txt containing hello']);
    expect(run.events.map((e) => e.type)).toEqual([
      'reasoning.delta',
      'assistant.delta',
      'assistant.delta',
      'tool.call',
      'tool.result',
      'tool.call',
      'tool.result',
      'assistant.delta',
    ]);
    const deltas = run.events.filter((e) => e.type === 'assistant.delta');
    // Chunks before a tool share a message id; text after a tool is a new message.
    expect(deltas[0]!.payload.messageId).toBe(deltas[1]!.payload.messageId);
    expect(deltas[2]!.payload.messageId).not.toBe(deltas[0]!.payload.messageId);
    expect(run.events[3]).toMatchObject({
      type: 'tool.call',
      payload: {
        toolCallId: 'read-1',
        kind: 'read',
        title: 'Read README.md',
        input: { file_path: 'README.md' },
      },
    });
    expect(run.events[4]).toMatchObject({ payload: { status: 'completed', output: '# demo' } });
    expect(run.requests).toEqual([
      {
        toolCallId: 'bash-1',
        title: 'Run `touch hello.txt`',
        description: JSON.stringify({ command: 'touch hello.txt' }, null, 2),
        options: [
          { optionId: 'allow-once', label: 'Allow', kind: 'allow_once' },
          { optionId: 'allow-always', label: 'Always allow', kind: 'allow_always' },
          { optionId: 'reject', label: 'Reject', kind: 'reject_once' },
        ],
      },
    ]);
    expect(run.events[6]).toMatchObject({
      payload: { toolCallId: 'bash-1', status: 'completed', output: 'done' },
    });
    await run.session.close();
  });

  describe('tool results in the shapes of claude-agent-acp 0.119.2', () => {
    /** The Read call as the adapter announces it (reporters/read.js). */
    const readCall = (id: string, path: string, input: Record<string, unknown>) =>
      ({
        sessionUpdate: 'tool_call',
        toolCallId: id,
        title: `Read ${path}`,
        kind: 'read',
        status: 'pending',
        rawInput: { file_path: path, ...input },
        locations: [{ path, line: 1 }],
        _meta: { claudeCode: { toolName: 'Read' } },
      }) satisfies acp.SessionUpdate;
    /**
     * The final update the adapter sends an AIR client (this driver declares
     * `jetbrains.air`) for a Read: renderer.result drops the text content of a
     * read that names a file and sends no rawOutput, so only the status comes.
     */
    const airReadDone = (id: string) =>
      ({
        sessionUpdate: 'tool_call_update',
        toolCallId: id,
        status: 'completed',
        _meta: { claudeCode: { toolName: 'Read' } },
      }) satisfies acp.SessionUpdate;

    async function resultsOf(replay: acp.SessionUpdate[]) {
      // The replay asks for no permission: any answer will do.
      const run = await runTurn(scriptedAgent({ replay }), () =>
        Promise.resolve({ decision: 'deny', optionId: 'reject' }),
      );
      await run.result;
      await run.session.close();
      return run.events.filter((event) => event.type === 'tool.result');
    }

    it('keeps the lines of a Read the adapter sent without its text (AIR client)', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'acp-read-'));
      try {
        const file = join(dir, 'json.lua');
        const lines = Array.from(
          { length: 30 },
          (_, n) => `local v${String(n + 1)} = ${String(n + 1)}`,
        );
        await writeFile(file, `${lines.join('\n')}\n`);
        await writeFile(join(dir, 'blob.bin'), Buffer.from([0x89, 0x50, 0x00, 0x01]));
        const results = await resultsOf([
          readCall('read-1', file, { limit: 15 }),
          airReadDone('read-1'),
          readCall('read-2', file, { offset: 29 }),
          airReadDone('read-2'),
          readCall('read-3', file, {}),
          airReadDone('read-3'),
          readCall('read-4', join(dir, 'blob.bin'), {}),
          airReadDone('read-4'),
        ]);
        // Labelled: the file may have changed since the agent read it.
        const note = '[read from the file by the runner after the tool finished]\n';
        expect(results.map((event) => event.payload.toolCallId)).toEqual([
          'read-1',
          'read-2',
          'read-3',
          'read-4',
        ]);
        expect(results.map((event) => event.payload.output)).toEqual([
          note + lines.slice(0, 15).join('\n'),
          note + lines.slice(28).join('\n'),
          note + lines.join('\n'),
          '',
        ]);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('never blocks on a Read whose path became a named pipe, and keeps the order of the turn', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'acp-read-fifo-'));
      try {
        const pipe = join(dir, 'replaced.lua');
        // A FIFO without a writer: a blocking open would hold the runner's event loop.
        execFileSync('mkfifo', [pipe]);
        const results = await resultsOf([readCall('fifo', pipe, {}), airReadDone('fifo')]);
        expect(results.map((event) => [event.payload.toolCallId, event.payload.output])).toEqual([
          ['fifo', ''],
        ]);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('shows a failed result without the fence the adapter wraps its text in', async () => {
      // tool-calls/content.js `toAcpContentBlock`: an error text goes through
      // `markdownEscape` (0.117.0 wrote the three backticks itself).
      const failed = (id: string, text: string) =>
        [
          {
            sessionUpdate: 'tool_call',
            toolCallId: id,
            title: 'Read /data/workspace/missing.txt',
            kind: 'read',
            status: 'pending',
            _meta: { claudeCode: { toolName: 'Read' } },
          },
          {
            sessionUpdate: 'tool_call_update',
            toolCallId: id,
            status: 'failed',
            content: [{ type: 'content', content: { type: 'text', text } }],
          },
        ] satisfies acp.SessionUpdate[];
      const results = await resultsOf([
        ...failed('plain', '```\nFile does not exist. Did you mean missing.md?\n```'),
        // A text that holds a fence gets a longer one around it.
        ...failed('nested', '````\nUnexpected token in:\n```json\n{ "a": }\n```\n````'),
        // Not the adapter's fence: a text that only starts with one is kept.
        ...failed('other', '```\nopen fence, then prose'),
      ]);
      expect(results.map(({ payload }) => [payload.status, payload.output])).toEqual([
        ['failed', 'File does not exist. Did you mean missing.md?'],
        ['failed', 'Unexpected token in:\n```json\n{ "a": }\n```'],
        ['failed', '```\nopen fence, then prose'],
      ]);
    });

    it('maps text, embedded resource, resource link, image and diff content to the output', async () => {
      const done = (id: string, content: acp.ToolCallContent[]) =>
        ({
          sessionUpdate: 'tool_call_update',
          toolCallId: id,
          status: 'completed',
          content,
        }) satisfies acp.SessionUpdate;
      const call = (id: string) =>
        ({
          sessionUpdate: 'tool_call',
          toolCallId: id,
          title: 'Tool',
          kind: 'other',
          status: 'pending',
        }) satisfies acp.SessionUpdate;
      const results = await resultsOf([
        call('text'),
        done('text', [{ type: 'content', content: { type: 'text', text: '```\n1\thello\n```' } }]),
        call('resource'),
        done('resource', [
          {
            type: 'content',
            content: {
              type: 'resource',
              resource: {
                uri: 'file:///data/workspace/a.txt',
                mimeType: 'text/plain',
                text: 'from a resource',
              },
            },
          },
        ]),
        call('link'),
        done('link', [
          {
            type: 'content',
            content: { type: 'resource_link', uri: 'file:///data/workspace/b.md', name: 'b.md' },
          },
        ]),
        call('image'),
        done('image', [
          {
            type: 'content',
            content: { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' },
          },
        ]),
        call('diff'),
        done('diff', [
          { type: 'diff', path: '/data/workspace/c.txt', oldText: 'a\n', newText: 'b\n' },
        ]),
      ]);
      expect(
        Object.fromEntries(
          results.map((event) => [event.payload.toolCallId, event.payload.output]),
        ),
      ).toEqual({
        text: '```\n1\thello\n```',
        resource: 'from a resource',
        link: 'b.md (file:///data/workspace/b.md)',
        image: '[image/png image]',
        diff: '--- /data/workspace/c.txt\nb\n',
      });
    });
  });

  it('maps a denied permission (without option id) to the first reject option', async () => {
    const agent = scriptedAgent();
    const run = await runTurn(agent, () => Promise.resolve({ decision: 'deny', optionId: null }));
    await expect(run.result).resolves.toMatchObject({ stopReason: 'end_turn' });
    expect(
      run.events.find((e) => e.type === 'tool.result' && e.payload.toolCallId === 'bash-1'),
    ).toMatchObject({
      payload: { status: 'failed', output: 'denied by user' },
    });
    expect(run.events.at(-1)).toMatchObject({ payload: { text: 'Skipped.' } });
    await run.session.close();
  });

  it('F05: never selects an allow option for a deny decision', async () => {
    const agent = scriptedAgent();
    const run = await runTurn(agent, () =>
      Promise.resolve({ decision: 'deny', optionId: 'allow-once' }),
    );
    await run.result;
    expect(
      run.events.find((e) => e.type === 'tool.result' && e.payload.toolCallId === 'bash-1'),
    ).toMatchObject({
      payload: { status: 'failed', output: 'denied by user' },
    });
    await run.session.close();
  });

  it.each([
    {
      name: 'includes cached input',
      usage: {
        inputTokens: 200,
        outputTokens: 31,
        cachedReadTokens: 40,
        cachedWriteTokens: 60,
        totalTokens: 331,
      },
      expected: { inputTokens: 300, outputTokens: 31 },
    },
    {
      name: 'accepts usage with no cache counters',
      usage: { inputTokens: 200, outputTokens: 31, totalTokens: 231 },
      expected: { inputTokens: 200, outputTokens: 31 },
    },
    {
      name: 'ignores malformed output usage',
      usage: { inputTokens: 200, outputTokens: '31', totalTokens: 231 },
      expected: null,
    },
    {
      name: 'keeps the explicit counts when the total differs',
      usage: { inputTokens: 200, outputTokens: 31, cachedReadTokens: 40, totalTokens: 231 },
      expected: { inputTokens: 240, outputTokens: 31 },
    },
  ])('$name in a prompt response', async ({ usage, expected }) => {
    const agent = scriptedAgent({ promptUsage: usage });
    const run = await runTurn(agent, () => Promise.reject(new Error('unused')));
    try {
      await expect(run.result).resolves.toEqual({ stopReason: 'end_turn', usage: expected });
    } finally {
      await run.session.close();
    }
  });

  it('writes a recoverable error for the adapter authentication response', async () => {
    const promptError = acp.RequestError.authRequired(
      undefined,
      'Failed to authenticate: this login reached its time limit and cannot be renewed.',
    );
    const run = await runTurn(scriptedAgent({ promptError }), () =>
      Promise.reject(new Error('unused')),
    );
    try {
      await expect(run.result).resolves.toMatchObject({ stopReason: 'error' });
      expect(run.events).toContainEqual({
        type: 'agent.error',
        payload: {
          turnId: 't-1',
          message: promptError.message,
          code: 'agent_auth_expired',
          fatal: false,
        },
      });
    } finally {
      await run.session.close();
    }
  });

  it('sends session/cancel when the turn is aborted and discards cancelled usage', async () => {
    const agent = scriptedAgent({
      waitForCancel: true,
      promptUsage: { inputTokens: 200, outputTokens: 31, totalTokens: 231 },
    });
    const controller = new AbortController();
    const run = await runTurn(agent, () => Promise.reject(new Error('unused')), controller);
    await expect.poll(() => run.events.length).toBe(1);
    controller.abort();
    await expect(run.result).resolves.toEqual({ stopReason: 'cancelled', usage: null });
    expect(agent.seen.cancels).toBe(1);
    await run.session.close();
  });

  it.each([
    ['end_turn', 'completed', ''],
    ['cancelled', 'failed', 'The turn ended before the tool finished'],
    ['refusal', 'failed', 'The turn ended before the tool finished'],
    ['max_tokens', 'failed', 'The turn ended before the tool finished'],
  ] as const)(
    'F23: resolves unfinished tools when Claude reports %s',
    async (stopReason, status, output) => {
      const agent = scriptedAgent({ stopWithOpenTool: stopReason });
      const run = await runTurn(agent, () => Promise.reject(new Error('unused')));
      try {
        await expect(run.result).resolves.toMatchObject({ stopReason });
        expect(
          run.events.filter((event) => event.type === 'tool.result').map((event) => event.payload),
        ).toEqual([
          { turnId: 't-1', toolCallId: 'read-1', status: 'completed', output: '# demo' },
          { turnId: 't-1', toolCallId: 'bash-1', status, output },
        ]);
      } finally {
        await run.session.close();
      }
    },
  );

  it('F14: never sends a prompt for an already-cancelled turn', async () => {
    const agent = scriptedAgent();
    const controller = new AbortController();
    controller.abort();
    const run = await runTurn(
      agent,
      () => Promise.resolve({ decision: 'deny', optionId: null }),
      controller,
    );
    try {
      await expect(run.result).resolves.toMatchObject({ stopReason: 'cancelled' });
      expect(agent.seen.prompts).toEqual([]);
    } finally {
      await run.session.close();
    }
  });

  it('F14: handles a rejected cancel notification when the transport closes during the write', async () => {
    const agent = scriptedAgent({ waitForCancel: true });
    const controller = new AbortController();
    const run = await runTurn(agent, () => Promise.reject(new Error('unused')), controller);
    await expect.poll(() => run.events.length).toBe(1);
    controller.abort();
    const closing = run.session.close();
    await expect(run.result).rejects.toThrow('ACP connection closed');
    await closing;
  });

  describe('F06: Manual permission mode is enforced, not only requested', () => {
    const start = (agent: ReturnType<typeof scriptedAgent>, onFatal?: (error: Error) => void) =>
      new ClaudeCodeDriver({ connect: () => ({ target: agent.app, process: null }) }).startSession({
        sessionId: 's',
        workdir: '/w',
        log: createLogger('silent'),
        ...(onFatal === undefined ? {} : { onFatal }),
      });

    it('refuses to start when the mode catalog is absent', async () => {
      await expect(start(scriptedAgent({ modes: 'absent' }))).rejects.toThrow(FatalDriverError);
    });

    it('refuses to start when Manual is not offered', async () => {
      await expect(start(scriptedAgent({ modes: 'no-manual' }))).rejects.toThrow(/Manual/);
    });

    it('refuses to start when the switch fails', async () => {
      await expect(start(scriptedAgent({ setModeFails: true }))).rejects.toThrow(FatalDriverError);
    });

    it('refuses to start when the agent reports another mode after the switch', async () => {
      const agent = scriptedAgent({ setModeReports: 'auto' });
      await expect(start(agent)).rejects.toThrow(/auto/);
      expect(agent.seen.modes).toEqual(['default']);
    });

    it('starts without a switch when the session is already in Manual', async () => {
      const agent = scriptedAgent({ modes: 'already-manual' });
      const session = await start(agent);
      expect(agent.seen.modes).toEqual([]);
      await session.close();
    });

    it('accepts plan mode (read-only, stricter than Manual) and the return to Manual', async () => {
      const agent = scriptedAgent({ modesThenEnd: ['plan', 'default'] });
      const fatal: Error[] = [];
      const session = await start(agent, (error) => fatal.push(error));
      const result = await session.runTurn({
        turnId: 't-1',
        text: 'plan first',
        signal: new AbortController().signal,
        emit: () => undefined,
        requestPermission: () => Promise.resolve({ decision: 'deny', optionId: null }),
      });
      expect(result.stopReason).toBe('end_turn');
      expect(fatal).toEqual([]);
      expect(agent.seen.cancels).toBe(0);
      await session.close();
    });

    describe('leaving plan mode, as adapter 0.119.2 asks it', () => {
      const leavePlan = async (answer: PermissionDecision) => {
        const agent = scriptedAgent({ modes: 'adapter', exitPlan: true });
        const fatal: Error[] = [];
        const session = await start(agent, (error) => fatal.push(error));
        const requests: PermissionRequest[] = [];
        const outcome = await session
          .runTurn({
            turnId: 't-1',
            text: 'plan it, then do it',
            signal: new AbortController().signal,
            emit: () => undefined,
            requestPermission: (request) => {
              requests.push(request);
              return Promise.resolve(answer);
            },
          })
          .catch((error: unknown) => error);
        await session.close();
        return { agent, fatal, requests, outcome };
      };

      it('a plain Allow picks "manually approve edits": the session stays in Manual', async () => {
        const run = await leavePlan({ decision: 'allow', optionId: null });
        expect(run.agent.seen.modes).toEqual(['default']);
        expect(run.requests[0]?.options.map((option) => option.optionId)).toEqual([
          'exit-plan-auto',
          'exit-plan-bypass',
          'exit-plan-default',
          'reject',
        ]);
        expect(run.agent.seen.selected).toEqual(['exit-plan-default']);
        expect(run.outcome).toEqual({ stopReason: 'end_turn', usage: null });
        expect(run.fatal).toEqual([]);
        expect(run.agent.seen.cancels).toBe(0);
      });

      it('a deny picks "keep planning"', async () => {
        const run = await leavePlan({ decision: 'deny', optionId: null });
        expect(run.agent.seen.selected).toEqual(['reject']);
        expect(run.outcome).toEqual({ stopReason: 'cancelled', usage: null });
        expect(run.fatal).toEqual([]);
      });

      it('F05: a deny carrying "use auto mode" resolves to "keep planning"', async () => {
        const run = await leavePlan({ decision: 'deny', optionId: 'exit-plan-auto' });
        expect(run.agent.seen.selected).toEqual(['reject']);
        expect(run.fatal).toEqual([]);
      });

      it('an explicit "use auto mode" stops the session', async () => {
        const run = await leavePlan({ decision: 'allow', optionId: 'exit-plan-auto' });
        expect(run.agent.seen.selected).toEqual(['exit-plan-auto']);
        expect(run.outcome).toBeInstanceOf(FatalDriverError);
        expect(run.fatal).toHaveLength(1);
        expect((run.fatal[0] as FatalDriverError).code).toBe('permission_mode_changed');
        expect(run.agent.seen.cancels).toBe(1);
      });
    });

    it('stops the session when the mode changes during a turn', async () => {
      const agent = scriptedAgent({ modeDuringTurn: 'bypassPermissions' });
      const fatal: Error[] = [];
      const session = await start(agent, (error) => fatal.push(error));
      const turn = session.runTurn({
        turnId: 't-1',
        text: 'hi',
        signal: new AbortController().signal,
        emit: () => undefined,
        requestPermission: () => Promise.resolve({ decision: 'deny', optionId: null }),
      });
      await expect(turn).rejects.toThrow(FatalDriverError);
      expect(fatal).toHaveLength(1);
      expect((fatal[0] as FatalDriverError).code).toBe('permission_mode_changed');
      expect(agent.seen.cancels).toBe(1);
      // The session stays unusable.
      await expect(
        session.runTurn({
          turnId: 't-2',
          text: 'again',
          signal: new AbortController().signal,
          emit: () => undefined,
          requestPermission: () => Promise.resolve({ decision: 'deny', optionId: null }),
        }),
      ).rejects.toThrow(FatalDriverError);
      expect(agent.seen.prompts).toEqual(['hi']);
      await session.close();
    });
  });

  it('fails to start when the agent requires authentication', async () => {
    const agent = scriptedAgent({ failSessionNew: true });
    const driver = new ClaudeCodeDriver({ connect: () => ({ target: agent.app, process: null }) });
    await expect(
      driver.startSession({ sessionId: 's', workdir: '/w', log: createLogger('silent') }),
    ).rejects.toThrow(/auth/i);
  });

  it('fails with the stderr tail when the adapter binary is missing', async () => {
    const driver = new ClaudeCodeDriver({ env: { PATH: '/nonexistent' } });
    await expect(
      driver.startSession({ sessionId: 's', workdir: '/', log: createLogger('silent') }),
    ).rejects.toThrow();
  });
});

it('passes MCP connections through ACP and projects a real local stdio tool call', async () => {
  const agent = scriptedAgent({ mcp: true });
  const driver = new ClaudeCodeDriver({
    env: {
      NODE_EXTRA_CA_CERTS: '/dev/null',
      SSL_CERT_FILE: '/image/ca.pem',
      PRIVATE_VAR: 'unused',
    },
    connect: () => ({ target: agent.app, process: null }),
  });
  const events: DriverEvent[] = [];
  const session = await driver.startSession({
    sessionId: 's',
    workdir: process.cwd(),
    log: createLogger('silent'),
    mcp: {
      servers: [
        {
          name: 'fixture',
          type: 'stdio',
          command: process.execPath,
          args: [fileURLToPath(new URL('../../test/fixtures/mcp-stdio.mjs', import.meta.url))],
          env: [{ name: 'FIXTURE_MODE', from: 'LOCAL_MODE' }],
        },
        {
          name: 'events',
          type: 'sse',
          url: 'https://tools.example.test/events',
          headers: [{ name: 'X-Mode', from: 'LOCAL_MODE' }],
        },
      ],
      variables: { LOCAL_MODE: 'ready' },
      directHosts: [],
      unavailable: () => expect.unreachable('both servers can be configured'),
    },
  });
  try {
    expect(agent.seen.mcpServers[0]).not.toHaveProperty('type');
    expect(agent.seen.mcpServers[0]).toMatchObject({
      env: [
        { name: 'NODE_EXTRA_CA_CERTS', value: '/dev/null' },
        { name: 'SSL_CERT_FILE', value: '/image/ca.pem' },
        { name: 'FIXTURE_MODE', value: 'ready' },
      ],
    });
    expect(agent.seen.mcpServers[1]).toEqual({
      name: 'events',
      type: 'sse',
      url: 'https://tools.example.test/events',
      headers: [{ name: 'X-Mode', value: 'ready' }],
    });
    await session.runTurn({
      turnId: 'mcp-turn',
      text: 'Call ping',
      signal: new AbortController().signal,
      emit: (event) => events.push(event),
      requestPermission: () => Promise.resolve({ decision: 'deny', optionId: null }),
    });
    expect(events).toMatchObject([
      { type: 'tool.call', payload: { toolCallId: 'ping-1', name: 'mcp__fixture__ping' } },
      {
        type: 'tool.result',
        payload: { toolCallId: 'ping-1', status: 'completed', output: 'pong' },
      },
    ]);
  } finally {
    await session.close();
  }
});

describe("Claude Code's auto mode behind the `auto` approval mode", () => {
  const start = (agent: ReturnType<typeof scriptedAgent>, onFatal?: (error: Error) => void) =>
    new ClaudeCodeDriver({ connect: () => ({ target: agent.app, process: null }) }).startSession({
      sessionId: 's',
      workdir: '/w',
      log: createLogger('silent'),
      ...(onFatal === undefined ? {} : { onFatal }),
    });
  const turn = (requests: PermissionRequest[] = []) => ({
    turnId: 't-1',
    text: 'go',
    signal: new AbortController().signal,
    emit: () => undefined,
    requestPermission: (request: PermissionRequest) => {
      requests.push(request);
      return Promise.resolve({ decision: 'deny' as const, optionId: null });
    },
  });

  it('opens in Manual, then lets auto mode decide in an `auto` turn', async () => {
    const agent = scriptedAgent({ modesThenEnd: ['auto'] });
    const fatal: Error[] = [];
    const session = await start(agent, (error) => fatal.push(error));
    expect(agent.seen.modes).toEqual(['default']);
    expect(await session.applyApprovalMode?.('auto')).toEqual({ decider: 'agent' });
    expect(agent.seen.modes).toEqual(['default', 'auto']);
    // Claude Code reporting auto during the turn is the mode asked for.
    expect((await session.runTurn(turn())).stopReason).toBe('end_turn');
    expect(fatal).toEqual([]);
    await session.close();
  });

  it('keeps Manual, and the fixed rule, for the other approval modes', async () => {
    const agent = scriptedAgent();
    const session = await start(agent);
    expect(await session.applyApprovalMode?.('approve_for_me')).toEqual({ decider: 'rule' });
    expect(await session.applyApprovalMode?.('auto_approve')).toEqual({ decider: 'rule' });
    expect(agent.seen.modes).toEqual(['default']);
    // From auto back to Manual when the approval mode changes.
    await session.applyApprovalMode?.('auto');
    expect(await session.applyApprovalMode?.('approve_for_me')).toEqual({ decider: 'rule' });
    expect(agent.seen.modes).toEqual(['default', 'auto', 'default']);
    await session.close();
  });

  it('falls back to Manual and the fixed rule when Claude Code turns auto into Accept edits', async () => {
    const agent = scriptedAgent({ autoFallback: 'acceptEdits' });
    const fatal: Error[] = [];
    const session = await start(agent, (error) => fatal.push(error));
    const first = await session.applyApprovalMode?.('auto');
    expect(first?.decider).toBe('rule');
    expect(first?.notice).toMatch(/not available for this model.*fixed approval rule decides/);
    // Accept edits is left at once, without stopping the session.
    expect(agent.seen.modes).toEqual(['default', 'auto', 'default']);
    expect(fatal).toEqual([]);
    // Not asked again for this model, and the session is told once.
    expect(await session.applyApprovalMode?.('auto')).toEqual({ decider: 'rule' });
    expect(agent.seen.modes).toEqual(['default', 'auto', 'default']);
    await session.close();
  });

  it('says once that the fixed rule decides when the catalog has no auto mode', async () => {
    const agent = scriptedAgent({ modes: 'manual-only' });
    const session = await start(agent);
    const first = await session.applyApprovalMode?.('auto');
    expect(first).toMatchObject({ decider: 'rule' });
    expect(first?.notice).toMatch(/does not offer its auto mode/);
    expect(await session.applyApprovalMode?.('auto')).toEqual({ decider: 'rule' });
    expect(agent.seen.modes).toEqual([]);
    await session.close();
  });

  it('changes the model in Manual: the adapter would turn auto into Accept edits', async () => {
    const agent = scriptedAgent({ modelSettings: true });
    const session = await start(agent);
    await session.applyApprovalMode?.('auto');
    await session.configure?.({ model: 'reasoning', effort: null });
    expect(agent.seen.modes).toEqual(['default', 'auto', 'default']);
    await session.close();
  });

  it('never leaves Accept edits active when Claude Code falls back to it during an auto turn', async () => {
    const agent = scriptedAgent({ modesThenEnd: ['acceptEdits'] });
    const fatal: Error[] = [];
    const notices: unknown[] = [];
    const session = await new ClaudeCodeDriver({
      connect: () => ({ target: agent.app, process: null }),
    }).startSession({
      sessionId: 's',
      workdir: '/w',
      log: createLogger('silent'),
      onFatal: (error) => fatal.push(error),
      emit: (event) => notices.push(event),
    });
    await session.applyApprovalMode?.('auto');
    await session.runTurn(turn()).catch(() => undefined);
    await vi.waitFor(() => {
      expect(agent.seen.modes).toEqual(['default', 'auto', 'default']);
    });
    await vi.waitFor(() => {
      expect(notices).toContainEqual({
        type: 'agent.error',
        payload: expect.objectContaining({
          code: 'approval_mode_fallback',
          fatal: false,
        }) as unknown,
      });
    });
    expect(fatal).toEqual([]);
    // Not asked again for this model: Manual and the fixed rule.
    expect(await session.applyApprovalMode?.('auto')).toEqual({ decider: 'rule' });
    expect(agent.seen.modes).toEqual(['default', 'auto', 'default']);
    await session.close();
  });

  it('still stops the session for Accept edits outside an auto turn', async () => {
    const agent = scriptedAgent({ modeDuringTurn: 'acceptEdits' });
    const fatal: Error[] = [];
    const session = await start(agent, (error) => fatal.push(error));
    await session.applyApprovalMode?.('approve_for_me');
    await session.runTurn(turn()).catch(() => undefined);
    expect(fatal.map(({ message }) => message).join()).toMatch(/acceptEdits/);
    await session.close();
  });

  it('still stops the session for any other mode during an auto turn', async () => {
    const agent = scriptedAgent({ modeDuringTurn: 'bypassPermissions' });
    const fatal: Error[] = [];
    const session = await start(agent, (error) => fatal.push(error));
    await session.applyApprovalMode?.('auto');
    await session.runTurn(turn()).catch(() => undefined);
    expect(fatal.map(({ message }) => message).join()).toMatch(/bypassPermissions/);
    await session.close();
  });
});

describe("refusals of Claude Code's auto mode", () => {
  /** The tool call, then its denial, as adapter 0.119.2 reports them (renderer.js `permissionDenied`). */
  const denial = (decisionReasonType: string): acp.SessionUpdate[] => [
    {
      sessionUpdate: 'tool_call',
      toolCallId: 'call-rm',
      title: 'rm -rf /',
      kind: 'execute',
      status: 'pending',
      rawInput: { command: 'rm -rf /' },
    },
    {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call-rm',
      status: 'failed',
      content: [
        { type: 'content', content: { type: 'text', text: 'Permission denied: Deletes the disk' } },
      ],
      _meta: {
        claudeCode: {
          toolName: 'Bash',
          toolResponse: { decisionReasonType, decisionReason: 'Deletes the disk' },
        },
      },
    },
  ];
  const run = async (mode: 'auto' | 'approve_for_me', type: string) => {
    const agent = scriptedAgent({ replay: denial(type) });
    const session = await new ClaudeCodeDriver({
      connect: () => ({ target: agent.app, process: null }),
    }).startSession({ sessionId: 's', workdir: '/w', log: createLogger('silent') });
    await session.applyApprovalMode?.(mode);
    const events: DriverEvent[] = [];
    await session.runTurn({
      turnId: 't-1',
      text: 'clean up',
      signal: new AbortController().signal,
      emit: (event) => events.push(event),
      requestPermission: () => Promise.resolve({ decision: 'deny', optionId: null }),
    });
    await session.close();
    return events.filter((event) => event.type === 'action.refused');
  };

  it('records a refusal by the classifier in an auto turn, with its reason', async () => {
    expect(await run('auto', 'classifier')).toEqual([
      {
        type: 'action.refused',
        payload: { turnId: 't-1', toolCallId: 'call-rm', reason: 'Deletes the disk' },
      },
    ]);
  });

  it('records nothing for a denial by a rule, or outside an auto turn', async () => {
    expect(await run('auto', 'rule')).toEqual([]);
    expect(await run('approve_for_me', 'classifier')).toEqual([]);
  });
});
