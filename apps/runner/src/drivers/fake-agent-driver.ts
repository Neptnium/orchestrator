import { DEFAULT_PLAN_ID, type AgentModel, type EventPayload, type PlanEntry } from '@app/protocol';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { withoutSecrets } from '../secrets.js';
import type {
  AgentDriver,
  AgentSession,
  AgentModelCatalog,
  AgentSettings,
  DriverSessionContext,
  TurnContext,
  TurnResult,
} from './agent-driver.js';

const execFileAsync = promisify(execFile);

/** Number of chunks the first assistant message is streamed in. */
const CHUNKS_PER_MESSAGE = 8;

/** The command the fake agent asks permission to run. */
const FAKE_COMMAND = ['echo', 'hello from the sandbox'] as const;
const FIXTURE_PROMPT = 'Please check the project and write the scripted timeline fixture';

/**
 * Scripted driver for development and tests: the same script for every
 * prompt, about 15 s at speed 1 (excluding the wait for the user's
 * permission answer).
 *
 * @remarks
 * The script exercises every event a real agent produces: streamed text, a
 * read-only tool call that really lists the workspace, an `execute` tool call
 * that asks for permission and really runs `echo` when allowed, and a final
 * summary. Every delay is multiplied by `speed` (`ORCH_FAKE_SPEED`), so tests
 * and the e2e script can run it in a fraction of a second or slow it down.
 */
export class FakeAgentDriver implements AgentDriver {
  /** Driver id. */
  readonly id = 'fake' as const;

  /**
   * Creates the driver.
   *
   * @param speed - Multiplier applied to every delay (1 = about 15 s per turn).
   * @param usage - Account snapshot explicitly supplied by a test.
   */
  constructor(
    private readonly speed: number,
    private readonly usage?: Omit<EventPayload<'usage.updated'>, 'driver'>,
  ) {}

  /**
   * Starts a fake session; nothing to spawn.
   *
   * @param ctx - Session context; only `workdir` is used.
   * @returns The session.
   */
  startSession(ctx: DriverSessionContext): Promise<AgentSession> {
    if (this.usage !== undefined) {
      ctx.emit?.({ type: 'usage.updated', payload: { ...this.usage, driver: 'fake' } });
    }
    return Promise.resolve(new FakeAgentSession(ctx.workdir, this.speed));
  }
}

const DEFAULT_FAKE_MODEL: AgentModel = {
  id: 'fake-default',
  label: 'Fake Default',
  isDefault: true,
  supportedEfforts: ['low', 'medium'],
};

const FAKE_MODELS: AgentModel[] = [
  DEFAULT_FAKE_MODEL,
  {
    id: 'fake-reasoning',
    label: 'Fake Reasoning',
    isDefault: false,
    supportedEfforts: ['high', 'xhigh'],
  },
];

/** One fake conversation; see {@link FakeAgentDriver}. */
class FakeAgentSession implements AgentSession {
  private model = DEFAULT_FAKE_MODEL;
  /**
   * Creates a session.
   *
   * @param workdir - Directory the fake tools run in.
   * @param speed - Delay multiplier.
   */
  constructor(
    private readonly workdir: string,
    private readonly speed: number,
  ) {}

  modelCatalog(): AgentModelCatalog {
    return { models: FAKE_MODELS, currentModelId: this.model.id };
  }

  configure({ model, effort }: AgentSettings): Promise<void> {
    const next = FAKE_MODELS.find((entry) =>
      model === null ? entry.isDefault : entry.id === model,
    );
    if (next === undefined || (effort !== null && !next.supportedEfforts.includes(effort))) {
      return Promise.reject(new Error('The scripted model or effort is unavailable'));
    }
    this.model = next;
    return Promise.resolve();
  }

  /**
   * Runs the scripted turn.
   *
   * @param turn - Turn context.
   * @returns `end_turn` with plausible fake usage.
   * @throws AbortError when the turn is cancelled; Error when a fake tool fails unexpectedly.
   */
  async runTurn(turn: TurnContext): Promise<TurnResult> {
    const { turnId, signal } = turn;
    const wait = (ms: number): Promise<void> => sleep(ms * this.speed, undefined, { signal });
    let outputChars = 0;
    let messages = 0;
    const say = async (text: string, chunkCount: number, chunkDelayMs: number): Promise<void> => {
      messages += 1;
      const messageId = `${turnId}-m${messages}`;
      for (const chunk of splitIntoChunks(text, chunkCount)) {
        await wait(chunkDelayMs);
        turn.emit({ type: 'assistant.delta', payload: { turnId, messageId, text: chunk } });
        outputChars += chunk.length;
      }
    };

    const fixturePath = turn.text === FIXTURE_PROMPT ? `fake-timeline-${randomUUID()}.txt` : null;
    const plan = (first: PlanEntry['status'], second: PlanEntry['status']): void => {
      turn.emit({
        type: 'plan.updated',
        payload: {
          turnId,
          planId: DEFAULT_PLAN_ID,
          explanation: null,
          entries: [
            { content: 'List the workspace', status: first, priority: null },
            { content: 'Check shell commands', status: second, priority: null },
          ],
        },
      });
    };
    plan('in_progress', 'pending');

    // (1) Acknowledge the prompt.
    await wait(1000);
    await say(
      `You asked: ${turn.text.slice(0, 60)}. I'll look at the workspace first.`,
      CHUNKS_PER_MESSAGE,
      250,
    );

    // (2) A read-only tool call that really lists the workspace.
    const listId = `${turnId}-c1`;
    await wait(700);
    turn.emit({
      type: 'tool.call',
      payload: {
        turnId,
        toolCallId: listId,
        name: 'list_files',
        title: 'Inspect the workspace',
        kind: 'read',
        input: { path: '.' },
      },
    });
    await wait(1200);
    turn.emit({
      type: 'tool.updated',
      payload: { turnId, toolCallId: listId, title: 'List files in the workspace' },
    });
    turn.emit({
      type: 'tool.result',
      payload: {
        turnId,
        toolCallId: listId,
        status: 'completed',
        output: await listWorkspace(this.workdir),
      },
    });

    plan('completed', 'in_progress');

    // (3) Explain the next step.
    await say(
      'The workspace looks fine. To check that commands work in the sandbox, I would like to run a harmless shell command.',
      CHUNKS_PER_MESSAGE,
      250,
    );

    // (4) An execute tool call that needs the user's permission.
    const runId = `${turnId}-c2`;
    const commandLine = FAKE_COMMAND.join(' ');
    await wait(700);
    turn.emit({
      type: 'tool.call',
      payload: {
        turnId,
        toolCallId: runId,
        name: 'run_command',
        title: `Run \`${commandLine}\``,
        kind: 'execute',
        input: { command: commandLine },
        command: commandLine,
      },
    });
    const answer = await turn.requestPermission({
      toolCallId: runId,
      title: `Run \`${commandLine}\``,
      description:
        fixturePath !== null
          ? `Run the command and write ${fixturePath} in the workspace.`
          : 'The agent wants to execute a shell command in the workspace.',
      options: [
        { optionId: 'allow', label: 'Allow', kind: 'allow_once' },
        { optionId: 'deny', label: 'Deny', kind: 'reject_once' },
      ],
    });
    signal.throwIfAborted();

    // (5) Run it, or skip it.
    if (answer.decision === 'allow') {
      await wait(1000);
      const [file, ...args] = FAKE_COMMAND;
      const { stdout } = await execFileAsync(file, args, {
        cwd: this.workdir,
        signal,
        env: withoutSecrets(process.env),
      });
      if (fixturePath !== null)
        await writeFile(join(this.workdir, fixturePath), 'timeline fixture\n', {
          flag: 'wx',
          signal,
        });
      turn.emit({
        type: 'tool.result',
        payload: { turnId, toolCallId: runId, status: 'completed', output: stdout, exitCode: 0 },
      });
      await say('The command succeeded.', 4, 250);
    } else {
      await wait(300);
      turn.emit({
        type: 'tool.result',
        payload: {
          turnId,
          toolCallId: runId,
          status: 'failed',
          output: 'Permission denied by the user',
        },
      });
      await say('Okay, I skipped running the command.', 4, 250);
    }

    plan('completed', answer.decision === 'allow' ? 'completed' : 'pending');
    // (6) Final summary.
    await wait(800);
    await say(
      fixturePath !== null && answer.decision === 'allow'
        ? `Summary: I listed the workspace, ran the command and wrote ${fixturePath}.`
        : 'Summary: I listed the files in the workspace and checked whether a shell command could run. This is a scripted fake agent, so nothing in the repository was changed.',
      16,
      250,
    );

    return {
      stopReason: 'end_turn',
      usage: {
        inputTokens: 1200 + Math.ceil(turn.text.length / 4),
        outputTokens: Math.ceil(outputChars / 4),
      },
    };
  }

  /** Nothing to release. */
  close(): Promise<void> {
    return Promise.resolve();
  }
}

/**
 * Splits text into about `count` chunks at word boundaries, so concatenating
 * the chunks gives the text back exactly.
 *
 * @param text - Text to split.
 * @param count - Wanted number of chunks.
 * @returns The chunks (fewer when the text has fewer words).
 */
function splitIntoChunks(text: string, count: number): string[] {
  const words = text.match(/\S+\s*/g) ?? [text];
  const n = Math.min(count, words.length);
  const chunks: string[] = [];
  for (let i = 0; i < n; i++) {
    const start = Math.floor((i * words.length) / n);
    const end = Math.floor(((i + 1) * words.length) / n);
    chunks.push(words.slice(start, end).join(''));
  }
  return chunks;
}

/**
 * Lists a directory like `ls -p`: sorted names, directories with a trailing slash.
 *
 * @param dir - Directory to list.
 * @returns One name per line, or `(empty)`.
 */
async function listWorkspace(dir: string): Promise<string> {
  const entries = await readdir(dir, { withFileTypes: true });
  const names = entries
    .map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name))
    .sort((a, b) => a.localeCompare(b));
  return names.length === 0 ? '(empty)' : names.join('\n');
}
