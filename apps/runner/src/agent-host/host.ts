import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import {
  AGENT_HOST_WS_PATH,
  HostedStepSchema,
  type HostedHostMessage,
  type ServerMessage,
} from '@app/protocol';
import { configureRunnerTls } from '../connection/runner-tls.js';
import { DEFAULT_CONNECTION_TIMINGS, ServerConnection } from '../connection/server-connection.js';
import { createLogger, LOG_LEVELS, type Logger } from '../log.js';

type Reply = Extract<ServerMessage, { type: 'agent_host.host_reply' }>;
type Turn = NonNullable<Reply['turn']>;

/** Runs one agent host connection and its isolated agent process. */
class AgentHost {
  private readonly connection: ServerConnection;
  private online = false;
  private receive: ((reply: Reply | null) => void) | null = null;

  constructor(
    url: string,
    token: string,
    private readonly entry: string,
    private readonly log: Logger,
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
            const reply = await this.exchange({ action: 'claim' }, signal);
            if (reply.turn !== null) {
              await this.runTurn(reply.turn, signal);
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

  private async runTurn(turn: Turn, signal: AbortSignal): Promise<void> {
    const home = await mkdtemp(join(tmpdir(), 'orch-agent-host-'));
    const processSignal = AbortSignal.any([signal, AbortSignal.timeout(30 * 60 * 1000)]);
    const child = spawn(
      process.execPath,
      [
        '--permission',
        `--allow-fs-read=${this.entry}`,
        `--allow-fs-read=${home}`,
        `--allow-fs-write=${home}`,
        this.entry,
      ],
      {
        cwd: home,
        env: { HOME: home, ORCH_AGENT_HOST_ROLE: 'child' },
        stdio: ['pipe', 'pipe', 'ignore'],
        signal: processSignal,
      },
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
      child.stdin.write(JSON.stringify({ text: turn.text, checkpoint: turn.checkpoint }) + '\n');
      for await (const line of output) {
        const step = HostedStepSchema.parse(JSON.parse(line));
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
      child.kill('SIGKILL');
      await closed;
      await rm(home, { recursive: true, force: true });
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
        new AgentHost(url.href, ORCH_AGENT_HOST_TOKEN, entry, log).run(controller.signal),
      ),
    );
  } finally {
    process.off('SIGINT', shutdown);
    process.off('SIGTERM', shutdown);
  }
}
