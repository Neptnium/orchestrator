import { addAbortListener } from 'node:events';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import {
  APPROVAL_MODE_INFO,
  AGENT_DRIVER_DEFINITIONS,
  modelProvider,
  STARTER_AGENT_MODELS,
  ToolPathSchema,
} from '@app/protocol';
import {
  FatalDriverError,
  type AgentDriver,
  type AgentModelCatalog,
  type AgentSession,
  type AgentSettings,
  type DriverSessionContext,
  type TokenUsage,
  type TurnContext,
  type TurnResult,
} from './agent-driver.js';
import { AgentProcess, agentEnvironment, agentFailure } from './agent-process.js';

/** Runs one Aider process per turn, restoring the sandbox's Markdown chat history. */
export class AiderDriver implements AgentDriver {
  readonly id = 'aider';

  /** Display metadata of this driver. */
  readonly definition = AGENT_DRIVER_DEFINITIONS[this.id];

  constructor(
    private readonly dataDir: string,
    private readonly command = 'aider',
  ) {}

  async startSession(ctx: DriverSessionContext): Promise<AgentSession> {
    if (ctx.approvalMode !== 'auto_approve') {
      throw new FatalDriverError(
        `Aider requires the ${APPROVAL_MODE_INFO.auto_approve.label} approval mode`,
        'permission_mode_unavailable',
      );
    }
    const gateway = ctx.modelGateway;
    if (gateway === undefined) {
      throw new FatalDriverError(
        'Aider needs a model gateway grant',
        'agent_credential_unavailable',
      );
    }
    const state = join(this.dataDir, 'runner', 'aider', ctx.sessionId);
    await mkdir(state, { recursive: true, mode: 0o700 });
    ctx.startupSignal?.throwIfAborted();
    return new AiderSession(this.command, ctx, state, gateway);
  }
}

class AiderSession implements AgentSession {
  private active: AgentProcess | null = null;
  private readonly models;
  private readonly defaultModel: string;
  private model: string;

  constructor(
    private readonly command: string,
    private readonly ctx: DriverSessionContext,
    private readonly state: string,
    private readonly gateway: NonNullable<DriverSessionContext['modelGateway']>,
  ) {
    this.models = (STARTER_AGENT_MODELS.aider ?? [])
      .filter(({ id }) => modelProvider(id) === gateway.api)
      .map((model, index) => ({ ...model, isDefault: index === 0 }));
    const first = this.models[0];
    if (first === undefined) throw new Error('No default model for the Aider provider');
    this.model = this.defaultModel = first.id;
  }

  modelCatalog(): AgentModelCatalog {
    return { models: this.models, currentModelId: this.model };
  }

  configure({ model, effort }: AgentSettings): Promise<void> {
    const target = model ?? this.defaultModel;
    if (effort !== null || modelProvider(target) !== this.gateway.api) {
      return Promise.reject(
        new Error('Aider uses the selected provider and the model’s default reasoning effort'),
      );
    }
    this.model = target;
    return Promise.resolve();
  }

  async runTurn(turn: TurnContext): Promise<TurnResult> {
    const interrupted = () => turn.signal.aborted;
    if (interrupted()) return { stopReason: 'cancelled', usage: null };
    const total = new AiderOutput(turn);
    const message = join(this.state, 'prompt.txt');
    const { api, baseUrl } = this.gateway;
    const env = agentEnvironment(process.env, {
      ...this.ctx.env,
      ...this.ctx.credential,
      ...(api === 'anthropic'
        ? {
            ANTHROPIC_API_BASE: baseUrl,
            ANTHROPIC_API_KEY: this.ctx.credential?.ANTHROPIC_AUTH_TOKEN ?? '',
          }
        : { OPENAI_API_BASE: baseUrl, OPENAI_BASE_URL: baseUrl }),
      PYTHONUNBUFFERED: '1',
      PYTHON_DOTENV_DISABLED: '1',
    });
    const filteredEnv = Object.fromEntries(
      Object.entries(env).filter(([key]) => !key.startsWith('AIDER_')),
    );
    const args = [
      '--config',
      '/dev/null',
      '--env-file',
      '/dev/null',
      '--model-settings-file',
      '/dev/null',
      '--model-metadata-file',
      '/dev/null',
      '--model',
      this.model,
      '--message-file',
      message,
      '--chat-history-file',
      join(this.state, 'chat.md'),
      '--restore-chat-history',
      '--input-history-file',
      join(this.state, 'input.history'),
      '--yes-always',
      '--stream',
      '--no-pretty',
      '--no-fancy-input',
      '--no-auto-commits',
      '--no-dirty-commits',
      '--no-gitignore',
      '--no-auto-lint',
      '--no-auto-test',
      '--no-suggest-shell-commands',
      '--analytics-disable',
      '--no-check-update',
    ];
    for (const attachment of turn.attachments ?? []) args.push('--read', attachment.path);
    try {
      await writeFile(message, turn.text, { mode: 0o600, signal: turn.signal });
      turn.signal.throwIfAborted();
      const child = new AgentProcess(
        this.command,
        args,
        this.ctx.workdir,
        filteredEnv,
        this.ctx.agentStopGraceMs,
      );
      this.active = child;
      using _abort = addAbortListener(turn.signal, () => {
        void child.stop().catch(() => undefined);
      });
      const { input, output } = child.nodeStreams();
      output.end();
      input.setEncoding('utf8');
      for await (const chunk of input) {
        if (!interrupted()) total.push(String(chunk));
      }
      const exit = await child.exited;
      if (interrupted()) return { stopReason: 'cancelled', usage: null };
      if (child.exitCode !== 0) throw new Error(exit);
      total.finish();
      return { stopReason: 'end_turn', usage: total.usage };
    } catch (error) {
      if (interrupted()) return { stopReason: 'cancelled', usage: null };
      throw agentFailure('aider', error, this.active);
    } finally {
      await this.close();
      await rm(message, { force: true });
    }
  }

  async close(): Promise<void> {
    await this.active?.stop();
    this.active = null;
  }
}

// Terminal status markers in the pinned Aider release. Usage formatted in
// thousands is rounded, so only a pair of exact counts is used.
const USAGE_LINE = /^Tokens: (\d+) sent(?:, [\d.k]+ cache (?:write|hit))*, (\d+) received\./;
const USAGE = z.object({ inputTokens: z.int().min(0), outputTokens: z.int().min(0) });

class AiderOutput {
  private pending = '';
  private reasoning = false;
  private separator = '';
  private nextTool = 0;
  usage: TokenUsage | null = null;

  constructor(private readonly turn: TurnContext) {}

  push(chunk: string): void {
    this.pending += chunk;
    const lines = this.pending.split('\n');
    this.pending = lines.pop() ?? '';
    for (const line of lines) this.line(line, '\n');
    if (this.pending.length > 4096) {
      this.text(this.pending);
      this.pending = '';
    }
  }

  finish(): void {
    this.line(this.pending, '');
    this.text(this.separator);
  }

  private line(line: string, ending: string): void {
    if (/^-{12,14}$/.test(line)) {
      this.text(this.separator);
      this.separator = line + ending;
      return;
    }
    if (this.separator !== '' && (line === '► **THINKING**' || line === '► **ANSWER**')) {
      this.separator = '';
      this.reasoning = line === '► **THINKING**';
      return;
    }
    this.text(this.separator);
    this.separator = '';
    const counts = USAGE_LINE.exec(line);
    if (counts !== null) {
      const reading = USAGE.safeParse({
        inputTokens: Number(counts[1]),
        outputTokens: Number(counts[2]),
      });
      if (reading.success) this.usage = reading.data;
      return;
    }
    const path = line.startsWith('Applied edit to ') ? line.slice('Applied edit to '.length) : '';
    if (path !== '' && ToolPathSchema.safeParse({ path, line: null }).success) {
      const turnId = this.turn.turnId;
      const toolCallId = `${turnId}:aider:${String(++this.nextTool)}`;
      this.turn.emit({
        type: 'tool.call',
        payload: {
          turnId,
          toolCallId,
          name: 'edit',
          title: line,
          kind: 'edit',
          input: { path },
          paths: [{ path, line: null }],
        },
      });
      this.turn.emit({
        type: 'tool.result',
        payload: { turnId, toolCallId, status: 'completed', output: line },
      });
      return;
    }
    this.text(line + ending);
  }

  private text(text: string): void {
    if (text === '') return;
    const turnId = this.turn.turnId;
    this.turn.emit({
      type: this.reasoning ? 'reasoning.delta' : 'assistant.delta',
      payload: {
        turnId,
        text,
        messageId: `${turnId}:aider:${this.reasoning ? 'thought' : 'message'}`,
      },
    });
  }
}
