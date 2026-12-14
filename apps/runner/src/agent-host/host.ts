import { execFile, spawn, type ChildProcessByStdio } from 'node:child_process';
import { copyFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import {
  AGENT_HOST_WS_PATH,
  HostedProcessStepSchema,
  modelGatewayBaseUrl,
  type HostedHostMessage,
  type ServerMessage,
} from '@app/protocol';
import { configureRunnerTls } from '../connection/runner-tls.js';
import { DEFAULT_CONNECTION_TIMINGS, ServerConnection } from '../connection/server-connection.js';
import { createLogger, LOG_LEVELS, type Logger } from '../log.js';

import { HOST_CONFINEMENT } from './claude-process.js';

type Reply = Extract<ServerMessage, { type: 'agent_host.host_reply' }>;
type Turn = NonNullable<Reply['turn']>;

/** Starts the confined turn worker with its private home and shutdown signal. */
export type LaunchClaude = (
  home: string,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
) => ChildProcessByStdio<Writable, Readable, null>;

const launchConfinedClaude: LaunchClaude = (home, env, signal) =>
  spawn(HOST_CONFINEMENT, [], {
    cwd: home,
    env,
    detached: true,
    stdio: ['pipe', 'pipe', 'ignore'],
    signal,
  });

/** Runs one agent host connection and supervises its isolated agent process. */
export class AgentHost {
  private readonly connection: ServerConnection;
  private online = false;
  private receive: ((reply: Reply | null) => void) | null = null;

  constructor(
    private readonly url: string,
    token: string,
    private readonly entry: string,
    private readonly log: Logger,
    private readonly claude: boolean,
    private readonly launchClaude: LaunchClaude = launchConfinedClaude,
  ) {
    this.connection = new ServerConnection({
      url,
      token,
      log,
      timings: DEFAULT_CONNECTION_TIMINGS,
      handlers: {
        onOpen: () => {
          this.online = true;
        },
        onClose: () => {
          this.online = false;
          this.receive?.(null);
        },
        onMessage: (message) => {
          if (message.type === 'agent_host.host_reply') this.receive?.(message);
        },
      },
    });
  }

  private exchange(request: HostedHostMessage, signal: AbortSignal): Promise<Reply> {
    signal.throwIfAborted();
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(3000)]);
    return new Promise((resolve, reject) => {
      const receive = (reply: Reply | null): void => {
        timeout.removeEventListener('abort', failed);
        this.receive = null;
        if (reply === null) reject(new Error('Agent host gateway disconnected'));
        else resolve(reply);
      };
      const failed = () => {
        receive(null);
        this.connection.reconnect();
      };
      this.receive = receive;
      timeout.addEventListener('abort', failed, { once: true });
      if (!this.connection.send({ type: 'agent_host.host', request })) receive(null);
    });
  }

  /**
   * Serves turns from the gateway until shutdown. Each connection leases one
   * turn at a time. An interrupted lease is never acquired by another host.
   *
   * @param signal - Service shutdown signal.
   */
  async run(signal: AbortSignal): Promise<void> {
    this.connection.start();
    try {
      while (!signal.aborted) {
        try {
          if (this.online) {
            const reply = await this.exchange(
              { action: 'claim', ...(this.claude && { claude: true as const }) },
              signal,
            );
            if (reply.turn !== null) {
              await this.runTurn(reply.turn, reply.credential, signal);
              continue;
            }
          }
        } catch {
          // A disconnected gateway expires the lease. Never replay a turn.
        }
        await delay(350, undefined, { signal }).catch(() => undefined);
      }
    } finally {
      await this.connection.stop();
    }
  }

  private async runTurn(
    turn: Turn,
    credential: string | undefined,
    signal: AbortSignal,
  ): Promise<void> {
    const claude = turn.driver === 'claude-code';
    const home = await mkdtemp(join(claude ? '/tmp' : tmpdir(), 'orch-agent-host-'));
    try {
      await this.runProcess(turn, credential, home, signal);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }

  private async runProcess(
    turn: Turn,
    credential: string | undefined,
    home: string,
    signal: AbortSignal,
  ): Promise<void> {
    const claude = turn.driver === 'claude-code';
    if (claude && (!this.claude || credential === undefined))
      throw new Error('Hosted Claude lease is incomplete');
    const processSignal = AbortSignal.any([signal, AbortSignal.timeout(30 * 60 * 1000)]);
    const env: NodeJS.ProcessEnv = {
      HOME: home,
      ORCH_AGENT_HOST_ROLE: claude ? 'claude-child' : 'child',
    };
    if (claude && process.env.NODE_EXTRA_CA_CERTS !== undefined) {
      const ca = join(home, 'gateway-ca.pem');
      await copyFile(process.env.NODE_EXTRA_CA_CERTS, ca);
      env.NODE_EXTRA_CA_CERTS = ca;
      env.SSL_CERT_FILE = ca;
    }
    const child = claude
      ? this.launchClaude(home, env, processSignal)
      : spawn(
          process.execPath,
          [
            '--permission',
            `--allow-fs-read=${this.entry}`,
            `--allow-fs-read=${home}`,
            `--allow-fs-write=${home}`,
            this.entry,
          ],
          { cwd: home, env, stdio: ['pipe', 'pipe', 'ignore'], signal: processSignal },
        );
    const closed = new Promise<void>((resolve) => {
      child.once('close', () => {
        resolve();
      });
    });
    // The failed process closes stdout. A terminal failure is published below.
    child.on('error', () => {});
    child.stdin.on('error', () => {});
    const output = createInterface({ input: child.stdout, crlfDelay: Infinity });
    const { sessionId, turnId } = turn;
    const ids = { sessionId, turnId };
    try {
      const gateway = new URL(this.url);
      gateway.protocol = 'https:';
      child.stdin.write(
        JSON.stringify({
          text: turn.text,
          checkpoint: turn.checkpoint,
          ...(claude && {
            credential,
            model: turn.model ?? null,
            gatewayUrl: modelGatewayBaseUrl(gateway.origin, 'anthropic'),
            instructions: turn.instructions,
          }),
        }) + '\n',
      );
      const lines = output[Symbol.asyncIterator]();
      let nextLine = lines.next();
      for (;;) {
        const timer = new AbortController();
        const line = await Promise.race([
          nextLine,
          delay(500, null, { signal: AbortSignal.any([processSignal, timer.signal]) }),
        ]).finally(() => {
          timer.abort();
        });
        if (line === null) {
          if (!(await this.exchange({ action: 'poll', ...ids }, processSignal)).active) return;
          continue;
        }
        if (line.done) break;
        nextLine = lines.next();
        const step = HostedProcessStepSchema.parse(JSON.parse(line.value));
        if (step.kind === 'ready') {
          if (!claude || !(await this.exchange({ action: 'ready', ...ids }, processSignal)).active)
            return;
          if (step.instructionsFromFile === true) {
            this.log.warn(
              'Hosted Claude ACP does not support prompt append. Using CLAUDE.md.',
              ids,
            );
          }
          continue;
        }
        const startedAt = performance.now();
        const sent = await this.exchange({ action: 'step', ...ids, step }, processSignal);
        if (!sent.active || step.kind !== 'tool') return;

        let waitMs = 30;
        for (;;) {
          await delay(waitMs, undefined, { signal: processSignal });
          const next = await this.exchange({ action: 'poll', ...ids }, processSignal);
          if (!next.active) return;
          if (next.answer?.callId === step.callId) {
            this.log.debug('Hosted tool round trip', {
              kind: step.tool.kind,
              durationMs: performance.now() - startedAt,
            });
            child.stdin.write(JSON.stringify(next.answer) + '\n');
            break;
          }
          if (performance.now() - startedAt > 1000) waitMs = 150;
        }
      }
      if (!processSignal.aborted) {
        await this.exchange({ action: 'step', ...ids, step: { kind: 'failed' } }, signal);
      }
    } finally {
      output.close();
      if (claude && child.pid !== undefined) {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
            this.log.warn('Could not signal the confined process group');
            child.kill('SIGKILL');
          }
        }
      } else {
        child.kill('SIGKILL');
      }
      await closed;
    }
  }
}

/**
 * Runs the deployable host role of the runner bundle.
 *
 * @param entry - Absolute pathname of the immutable runner bundle.
 */
export async function runAgentHost(entry: string): Promise<void> {
  const { ORCH_AGENT_HOST_URL, ORCH_AGENT_HOST_TOKEN, ORCH_AGENT_HOST_CA_FILE } = process.env;
  if (!ORCH_AGENT_HOST_URL || !ORCH_AGENT_HOST_TOKEN || ORCH_AGENT_HOST_TOKEN.length < 32) {
    throw new Error('Agent host requires ORCH_AGENT_HOST_URL and ORCH_AGENT_HOST_TOKEN');
  }
  const url = new URL(AGENT_HOST_WS_PATH, ORCH_AGENT_HOST_URL);
  if (!['ws:', 'wss:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('Invalid agent host server URL');
  }
  if (ORCH_AGENT_HOST_CA_FILE) {
    configureRunnerTls((await readFile(ORCH_AGENT_HOST_CA_FILE, 'utf8')).trim() || undefined);
  }
  const claude = ['true', '1'].includes(process.env.ORCH_AGENT_HOST_EXPERIMENTAL_CLAUDE ?? '');
  if (claude) {
    if (url.protocol !== 'wss:' || process.platform !== 'linux') {
      throw new Error('Experimental Claude hosting requires Linux and runner TLS');
    }
    await promisify(execFile)(HOST_CONFINEMENT, ['--probe'], { timeout: 3000 }).catch(() => {
      throw new Error(
        'Experimental Claude hosting requires a working Linux Landlock ABI 3 launcher',
      );
    });
  }
  const parallel = Number(process.env.ORCH_AGENT_HOST_CONCURRENCY ?? '2');
  if (!Number.isInteger(parallel) || parallel < 1 || parallel > 8) {
    throw new Error('ORCH_AGENT_HOST_CONCURRENCY must be an integer from 1 to 8');
  }
  delete process.env.ORCH_AGENT_HOST_TOKEN;
  const controller = new AbortController();
  const shutdown = () => {
    controller.abort();
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  const log = createLogger(
    LOG_LEVELS.find((level) => level === process.env.ORCH_LOG_LEVEL) ?? 'info',
  );
  try {
    await Promise.all(
      Array.from({ length: parallel }, () =>
        new AgentHost(url.href, ORCH_AGENT_HOST_TOKEN, entry, log, claude).run(controller.signal),
      ),
    );
  } finally {
    process.off('SIGINT', shutdown);
    process.off('SIGTERM', shutdown);
  }
}
