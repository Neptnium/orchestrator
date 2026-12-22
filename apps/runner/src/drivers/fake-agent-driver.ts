import {
  AGENT_AUTH_EXPIRED,
  AGENT_DRIVER_DEFINITIONS,
  agentOptionsProblem,
  refusedAgentOptions,
  DEFAULT_PLAN_ID,
  type AgentModel,
  type AgentOptions,
  type EventPayload,
  type PlanEntry,
} from '@app/protocol';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { access, appendFile, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';

import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { errorMessage } from '../log.js';
import { runFakeReview } from '../reviews/fake-reviewer.js';
import { withoutSecrets } from '../secrets.js';
import { PULL_REQUEST_TOOL_NAME } from '../tools/tool-protocol.js';
import {
  FAKE_ORCHESTRATOR_FLOW_MARKER,
  runFakeOrchestratorTurn,
} from '../orchestrator/fake-flow.js';
import {
  AgentOptionsRefusedError,
  type AgentDriver,
  type AgentSession,
  type AgentModelCatalog,
  type AgentSettings,
  type DriverSessionContext,
  type TurnContext,
  type TurnResult,
} from './agent-driver.js';

const execFileAsync = promisify(execFile);

/**
 * Prompt that makes the fake agent answer with the model, the effort and the
 * agent options its last `configure` left in effect, as JSON.
 */
export const FAKE_OPTIONS_PROMPT = '[fake:options]';

/** Number of chunks the first assistant message is streamed in. */
const CHUNKS_PER_MESSAGE = 8;

/** The command the fake agent asks permission to run. */
const FAKE_COMMAND = ['echo', 'hello from the sandbox'] as const;
const FIXTURE_PROMPT = 'Please check the project and write the scripted timeline fixture';

/**
 * Text that makes the fake agent run its git flow instead of its default
 * script, when a prompt contains it: commit a change, push the branch, ask
 * for the pull request (`orch-pr`).
 */
export const FAKE_GIT_FLOW_MARKER = '[fake:git]';

/** Prompt that lists the configured MCP server names without opening them. */
export const FAKE_MCP_LIST_PROMPT = '[fake:mcp]';

/** File the fake agent's git flow appends a line to and commits. */
export const FAKE_GIT_FLOW_FILE = 'fake-agent-change.md';

/** Title of the pull request the fake agent's git flow asks for. */
export const FAKE_PULL_REQUEST_TITLE = 'Fake agent change';

/** Deadline of each command of the fake agent's git flow, in milliseconds. */
const FAKE_GIT_COMMAND_TIMEOUT_MS = 120_000;

/**
 * Prompt that runs the scripted browsing flow instead of the default script:
 * `browse`, or `browse <address>` to open an address and read it.
 */
export const FAKE_BROWSE_PROMPT = /^browse(?:\s+(\S+))?$/i;

/** Command the fake agent drives the sandbox's browser with, as a real agent would. */
const BROWSER_COMMAND = 'orch-browser';

/** The page the browsing flow serves from inside the sandbox when it is given no address. */
const FAKE_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Fake agent page</title>
<style>body{font-family:sans-serif;margin:48px;background:#f4f1ea;color:#1c1c1c}
input,button{font-size:18px;padding:8px 12px}#out{margin-top:24px;font-size:24px}</style></head>
<body><h1>Served from the sandbox</h1>
<p><input id="name" placeholder="Your name"> <button id="greet">Greet</button></p>
<p id="out"></p><p><a id="next" href="/done">Next page</a></p>
<script>document.getElementById('greet').addEventListener('click', () => {
  document.getElementById('out').textContent = 'Hello, ' + document.getElementById('name').value + '!';
});</script></body></html>`;

/** The second page of the browsing flow. */
const FAKE_DONE_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Fake agent page: done</title></head>
<body style="font-family:sans-serif;margin:48px"><h1>Done</h1><p>The fake agent got here by a click.</p></body></html>`;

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
  /** Display metadata of this driver. */
  readonly definition = AGENT_DRIVER_DEFINITIONS[this.id];

  /**
   * Creates the driver.
   *
   * @param speed - Multiplier applied to every delay (1 = about 15 s per turn).
   * @param usage - Account snapshot explicitly supplied by a test.
   * @param gitCommandTimeoutMs - Deadline of each command of the git flow; tests shorten it.
   */
  constructor(
    private readonly speed: number,
    private readonly usage?: Omit<EventPayload<'usage.updated'>, 'driver'>,
    private readonly gitCommandTimeoutMs = FAKE_GIT_COMMAND_TIMEOUT_MS,
  ) {}

  /**
   * Starts a fake session; nothing to spawn.
   *
   * @param ctx - Session context with the working directory, environment and MCP declarations.
   * @returns The session.
   */
  async startSession(ctx: DriverSessionContext): Promise<AgentSession> {
    if (this.usage !== undefined) {
      ctx.emit?.({ type: 'usage.updated', payload: { ...this.usage, driver: 'fake' } });
    }
    const conversation = ctx.conversation;
    const id = conversation?.id ?? randomUUID();
    if (conversation !== undefined && conversation.id === undefined) {
      await conversation.saveId(id);
    }
    const transcript =
      conversation === undefined ? undefined : join(conversation.directory, `fake-${id}.txt`);
    if (conversation !== undefined && transcript !== undefined) {
      await adoptHostedCheckpoint(conversation.directory, transcript);
    }
    return new FakeAgentSession(
      ctx.workdir,
      this.speed,
      ctx.env ?? {},
      this.gitCommandTimeoutMs,
      ctx.mcp?.servers.map(({ name }) => name) ?? [],
      transcript,
      ctx.onAgentOptionsRefused,
    );
  }
}

/** What the removed agent host mode's fake process saved, the same text as a transcript. */
const HOSTED_CHECKPOINT_FILE = 'hosted-fake-checkpoint.txt';

/**
 * Takes over the text a session saved while the removed agent host mode ran
 * it, when the session has no transcript of its own yet, so that
 * `[fake:recall]` still finds it.
 *
 * @param directory - The session's conversation directory.
 * @param transcript - The transcript path of this driver.
 */
async function adoptHostedCheckpoint(directory: string, transcript: string): Promise<void> {
  const exists = await access(transcript).then(
    () => true,
    () => false,
  );
  if (exists) return;
  await rename(join(directory, HOSTED_CHECKPOINT_FILE), transcript).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  });
}

const DEFAULT_FAKE_MODEL: AgentModel = {
  id: 'fake-default',
  label: 'Fake Default',
  isDefault: true,
  supportedEfforts: ['low', 'medium'],
  // Known to take none, so an option asked for on it is refused.
  supportedOptions: { fastMode: false, ultracode: false, autoCompactWindows: [] },
};

const FAKE_MODELS: AgentModel[] = [
  DEFAULT_FAKE_MODEL,
  {
    id: 'fake-reasoning',
    label: 'Fake Reasoning',
    isDefault: false,
    supportedEfforts: ['high', 'xhigh'],
    // Every agent option, so tests and the UI can exercise them.
    supportedOptions: {
      fastMode: true,
      ultracode: true,
      autoCompactWindows: ['200k', '500k', '1m'],
    },
  },
];

/** One fake conversation; see {@link FakeAgentDriver}. */
class FakeAgentSession implements AgentSession {
  private model = DEFAULT_FAKE_MODEL;
  /** Agent options in effect, as the last successful `configure` set them. */
  agentOptions: AgentOptions = {};
  /** Effort in effect, as the last successful `configure` set it. */
  private effort: AgentSettings['effort'] = null;
  /**
   * Creates a session.
   *
   * @param workdir - Directory the fake tools run in.
   * @param speed - Delay multiplier.
   * @param env - Variables the session's commands get (the runner's tools, no prompts).
   * @param gitCommandTimeoutMs - Deadline of each command of the git flow.
   * @param mcpServerNames - Configured server names, for the MCP list prompt.
   * @param transcript - Disk transcript for the scripted remember and recall prompts.
   * @param onAgentOptionsRefused - Reports options the scripted agent turns off.
   */
  constructor(
    private readonly workdir: string,
    private readonly speed: number,
    private readonly env: Readonly<Record<string, string>>,
    private readonly gitCommandTimeoutMs: number,
    private readonly mcpServerNames: readonly string[],
    private readonly transcript?: string,
    private readonly onAgentOptionsRefused?: DriverSessionContext['onAgentOptionsRefused'],
  ) {}

  modelCatalog(): AgentModelCatalog {
    return { models: FAKE_MODELS, currentModelId: this.model.id };
  }

  configure({ model, effort, agentOptions }: AgentSettings): Promise<void> {
    const next = FAKE_MODELS.find((entry) =>
      model === null ? entry.isDefault : entry.id === model,
    );
    if (next === undefined || (effort !== null && !next.supportedEfforts.includes(effort))) {
      return Promise.reject(new Error('The scripted model or effort is unavailable'));
    }
    const problem = agentOptionsProblem('fake', next, agentOptions);
    if (problem !== null) {
      return Promise.reject(
        new AgentOptionsRefusedError(refusedAgentOptions('fake', next, agentOptions), problem),
      );
    }
    this.model = next;
    this.effort = effort;
    this.agentOptions = agentOptions ?? {};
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
    if (turn.text.trim() === FAKE_OPTIONS_PROMPT) {
      // What the last `configure` left in effect, for tests of the first configuration.
      const text = JSON.stringify({
        model: this.model.id,
        effort: this.effort,
        agentOptions: this.agentOptions,
      });
      turn.emit({
        type: 'assistant.delta',
        payload: { turnId: turn.turnId, messageId: `${turn.turnId}-options`, text },
      });
      return { stopReason: 'end_turn', usage: null };
    }
    if (turn.text.trim() === '[fake:refuse-fast]') {
      // Accepted at configure, refused later, as Claude Code does.
      if (this.agentOptions.fastMode === true) {
        const { fastMode: _refused, ...rest } = this.agentOptions;
        this.agentOptions = rest;
        turn.emit({
          type: 'agent.error',
          payload: {
            turnId: turn.turnId,
            message: 'The fake agent turned fast mode off',
            code: 'agent_option_refused',
            fatal: false,
          },
        });
        this.onAgentOptionsRefused?.(['fastMode']);
      }
      return { stopReason: 'end_turn', usage: null };
    }
    if (turn.text.trim() === '[fake:auth-expired]') {
      turn.emit({
        type: 'agent.error',
        payload: {
          turnId: turn.turnId,
          message: 'The fake agent sign-in expired',
          code: AGENT_AUTH_EXPIRED,
          fatal: false,
        },
      });
      return { stopReason: 'error', usage: null };
    }
    const remember = turn.text.match(/^\[fake:remember\] (.+)$/);
    if (this.transcript !== undefined && (remember !== null || turn.text === '[fake:recall]')) {
      turn.signal.throwIfAborted();
      if (remember?.[1] !== undefined) {
        await writeFile(this.transcript, remember[1], { mode: 0o600, flush: true });
      }
      const text = await readFile(this.transcript, 'utf8');
      turn.emit({
        type: 'assistant.delta',
        payload: { turnId: turn.turnId, messageId: `${turn.turnId}-memory`, text },
      });
      return { stopReason: 'end_turn', usage: null };
    }
    if (turn.text.trim() === FAKE_MCP_LIST_PROMPT) {
      turn.signal.throwIfAborted();
      turn.emit({
        type: 'assistant.delta',
        payload: {
          turnId: turn.turnId,
          messageId: `${turn.turnId}-mcp`,
          text:
            this.mcpServerNames.length === 0 ? 'No MCP servers' : this.mcpServerNames.join('\n'),
        },
      });
      return { stopReason: 'end_turn', usage: null };
    }
    for (const [index, attachment] of (turn.attachments ?? []).entries()) {
      const bytes = await readFile(attachment.path, { signal: turn.signal });
      const digest = createHash('sha256').update(bytes).digest('hex');
      turn.emit({
        type: 'assistant.delta',
        payload: {
          turnId: turn.turnId,
          messageId: `${turn.turnId}-attachment-${index}`,
          text: `Read attachment ${attachment.name} (${bytes.length} bytes, SHA-256 ${digest})`,
        },
      });
    }
    if (turn.source?.kind === 'review_request') {
      return runFakeReview(turn, { workdir: this.workdir, env: this.env, speed: this.speed });
    }
    if (turn.text.includes(FAKE_GIT_FLOW_MARKER)) return this.runGitFlow(turn);
    if (turn.text.includes(FAKE_ORCHESTRATOR_FLOW_MARKER)) {
      // No deadline: a command waits while the user is asked to approve it
      // (`approve_for_me`), and bounds the rest of its wait itself.
      return runFakeOrchestratorTurn(turn, (executable, args) =>
        this.command(executable, args, turn.signal, null),
      );
    }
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

    const browse = FAKE_BROWSE_PROMPT.exec(turn.text.trim());
    if (browse !== null) {
      await this.browse(turn, browse[1] ?? null, say, wait);
      return {
        stopReason: 'end_turn',
        usage: { inputTokens: 900, outputTokens: Math.ceil(outputChars / 4) },
      };
    }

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
        env: { ...withoutSecrets(process.env), ...this.env },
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

  /**
   * The scripted git flow ({@link FAKE_GIT_FLOW_MARKER}): appends a line to
   * {@link FAKE_GIT_FLOW_FILE} and commits it, runs `git push`, then asks
   * for the pull request with the pull request tool (`orch-pr`), each as an `execute` tool call
   * without a permission request. A failed step ends the flow.
   *
   * @param turn - Turn context.
   * @returns `end_turn`.
   * @throws AbortError when the turn is cancelled.
   */
  private async runGitFlow(turn: TurnContext): Promise<TurnResult> {
    const { turnId, signal } = turn;
    const wait = (ms: number): Promise<void> => sleep(ms * this.speed, undefined, { signal });
    const say = (index: number, text: string): void => {
      turn.emit({
        type: 'assistant.delta',
        payload: { turnId, messageId: `${turnId}-m${String(index)}`, text },
      });
    };
    const steps: { title: string; command: string; run: () => Promise<CommandOutcome> }[] = [
      {
        title: `Commit ${FAKE_GIT_FLOW_FILE}`,
        command: `git commit -m 'Fake change'`,
        run: async () => {
          await appendFile(join(this.workdir, FAKE_GIT_FLOW_FILE), `Change of ${turnId}\n`);
          const added = await this.command('git', ['add', '--', FAKE_GIT_FLOW_FILE], signal);
          if (added.exitCode !== 0) return added;
          return this.command(
            'git',
            ['commit', '--quiet', '-m', `Fake change (${turnId})`],
            signal,
          );
        },
      },
      {
        title: 'Push the branch',
        command: 'git push',
        run: () => this.command('git', ['push', '--quiet'], signal),
      },
      {
        title: 'Ask for the pull request',
        command: `${PULL_REQUEST_TOOL_NAME} --title '${FAKE_PULL_REQUEST_TITLE}'`,
        run: () =>
          this.command(
            PULL_REQUEST_TOOL_NAME,
            [
              '--title',
              FAKE_PULL_REQUEST_TITLE,
              '--body',
              `Opened by the fake agent in ${turnId}.`,
            ],
            signal,
          ),
      },
    ];
    say(1, 'I will commit a change, push the branch and ask for its pull request.');
    let completed = 0;
    for (const [index, step] of steps.entries()) {
      const toolCallId = `${turnId}-g${String(index + 1)}`;
      await wait(100);
      turn.emit({
        type: 'tool.call',
        payload: {
          turnId,
          toolCallId,
          name: 'run_command',
          title: step.title,
          kind: 'execute',
          input: { command: step.command },
          command: step.command,
        },
      });
      const outcome = await step.run();
      signal.throwIfAborted();
      turn.emit({
        type: 'tool.result',
        payload: {
          turnId,
          toolCallId,
          status: outcome.exitCode === 0 ? 'completed' : 'failed',
          output: outcome.output,
          exitCode: outcome.exitCode,
        },
      });
      if (outcome.exitCode !== 0) break;
      completed += 1;
    }
    say(
      2,
      completed === steps.length
        ? 'Done: the change is committed, pushed, and its pull request was asked for.'
        : 'I stopped: a step failed.',
    );
    return { stopReason: 'end_turn', usage: { inputTokens: 300, outputTokens: 60 } };
  }

  /**
   * Runs a command of a scripted flow in the workspace, with the session's
   * environment.
   *
   * @param file - Program.
   * @param args - Arguments.
   * @param signal - The turn's signal.
   * @param timeoutMs - Deadline; the git flow's by default, null for none.
   * @returns Exit code and combined output.
   * @throws AbortError when the turn is cancelled.
   */
  private async command(
    file: string,
    args: string[],
    signal: AbortSignal,
    timeoutMs: number | null = this.gitCommandTimeoutMs,
  ): Promise<CommandOutcome> {
    try {
      const { stdout, stderr } = await execFileAsync(file, args, {
        cwd: this.workdir,
        signal,
        // 0: no deadline (`execFile`).
        timeout: timeoutMs ?? 0,
        env: { ...withoutSecrets(process.env), ...this.env },
      });
      return { exitCode: 0, output: `${stdout}${stderr}` };
    } catch (error) {
      signal.throwIfAborted();
      const failure = error as { code?: unknown; stdout?: unknown; stderr?: unknown };
      const text = (value: unknown): string => (typeof value === 'string' ? value : '');
      const output = `${text(failure.stdout)}${text(failure.stderr)}`;
      return {
        exitCode: typeof failure.code === 'number' ? failure.code : 1,
        output: output === '' ? errorMessage(error) : output,
      };
    }
  }

  /**
   * Runs the scripted browsing flow.
   *
   * @param turn - Turn context.
   * @param address - Address to open, or null to serve a page from the sandbox.
   * @param say - Streams an assistant message.
   * @param wait - Waits, scaled by the driver's speed.
   * @throws AbortError when the turn is cancelled.
   */
  private async browse(
    turn: TurnContext,
    address: string | null,
    say: (text: string, chunkCount: number, chunkDelayMs: number) => Promise<void>,
    wait: (ms: number) => Promise<void>,
  ): Promise<void> {
    const { turnId, signal } = turn;
    let calls = 0;
    // Runs one `orch-browser` command as a tool call, and reports its result.
    const tool = async (...args: string[]): Promise<{ ok: boolean; output: string }> => {
      calls += 1;
      const toolCallId = `${turnId}-b${calls}`;
      const commandLine = [BROWSER_COMMAND, ...args.map(shellQuote)].join(' ');
      await wait(200);
      turn.emit({
        type: 'tool.call',
        payload: {
          turnId,
          toolCallId,
          name: BROWSER_COMMAND,
          title: `Run \`${commandLine}\``,
          kind: 'execute',
          input: { command: commandLine },
        },
      });
      let ok = true;
      let output: string;
      try {
        const { stdout } = await execFileAsync(BROWSER_COMMAND, args, {
          cwd: this.workdir,
          signal,
          timeout: 120_000,
          env: { ...withoutSecrets(process.env), ...this.env },
        });
        output = stdout;
      } catch (error) {
        signal.throwIfAborted();
        ok = false;
        const failed = error as { stderr?: string; message?: string };
        output = failed.stderr?.trim() || failed.message || 'The command failed';
      }
      turn.emit({
        type: 'tool.result',
        payload: { turnId, toolCallId, status: ok ? 'completed' : 'failed', output },
      });
      return { ok, output };
    };

    await say("I'll look at a page in the sandbox's browser.", 4, 100);
    if (address !== null) {
      if ((await tool('open', address)).ok) await tool('text');
      await say(`That is what ${address} shows from this sandbox.`, 4, 100);
      return;
    }

    const pages = createServer((request, response) => {
      response.setHeader('content-type', 'text/html; charset=utf-8');
      response.end(request.url === '/done' ? FAKE_DONE_PAGE : FAKE_PAGE);
    });
    await new Promise<void>((resolve) => pages.listen(0, '127.0.0.1', resolve));
    const shot = join(tmpdir(), `orch-fake-browse-${turnId.replace(/[^A-Za-z0-9-]/g, '')}.png`);
    try {
      const origin = `http://127.0.0.1:${(pages.address() as AddressInfo).port}`;
      if (!(await tool('open', `${origin}/`)).ok) {
        await say('The browser is not available in this sandbox, so I stopped there.', 4, 100);
        return;
      }
      await tool('text', 'h1');
      await tool('type', '#name', 'sandbox');
      await tool('click', '#greet');
      const greeting = await tool('text', '#out');
      await tool('click', 'text=Next page');
      await tool('screenshot', shot);
      await tool('status');
      await say(
        `I typed a name, clicked the button and the page answered "${greeting.output.split('\n')[0] ?? ''}". Then I followed a link. This is a scripted fake agent.`,
        8,
        100,
      );
    } finally {
      pages.close();
      pages.closeAllConnections();
      await rm(shot, { force: true });
    }
  }

  /** Nothing to release. */
  close(): Promise<void> {
    return Promise.resolve();
  }
}

/** Exit code and output of a command of the fake agent. */
interface CommandOutcome {
  exitCode: number;
  output: string;
}

/**
 * Quotes an argument for display in a command line.
 *
 * @param argument - The argument.
 * @returns The argument, in single quotes when it has characters a shell reads.
 */
function shellQuote(argument: string): string {
  return /^[A-Za-z0-9_./:=@%+-]+$/.test(argument)
    ? argument
    : `'${argument.replaceAll("'", "'\\''")}'`;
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
