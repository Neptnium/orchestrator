/**
 * Entry point of the sandbox runner (`node /opt/runner/runner.mjs`): reads
 * the configuration from the environment, starts the {@link Runner} and stops
 * it gracefully on SIGTERM or SIGINT.
 *
 * @packageDocumentation
 */
import { constants } from 'node:fs';
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SANDBOX_SUSPENDED_EXIT_CODE,
  SandboxOrphanStopMinutesSchema,
  SHARED_AGENT_HOME_FILE_ENV,
} from '@app/protocol';
import { runHostedClaudeProcess } from './agent-host/claude-process.js';
import { runAgentHost } from './agent-host/host.js';
import { runHostedFakeProcess } from './agent-host/fake-process.js';
import { ConfigError, loadConfigFromEnv, type RunnerConfig } from './config.js';
import { configureRunnerTls } from './connection/runner-tls.js';
import { createLogger, errorMessage, LOG_LEVELS } from './log.js';
import {
  type AgentLoginConfig,
  isAgentLoginMode,
  loadAgentLoginConfig,
  runAgentLogin,
} from './login/agent-login.js';
import { Runner } from './runner.js';

/**
 * Runs the sign-in mode (docs/protocol.md, "Agent accounts"): the agent
 * CLI's own login, then exits. The container is removed by the server.
 *
 * @returns Resolves when the sign-in ended; sets the exit code.
 */
async function signIn(): Promise<void> {
  const level = LOG_LEVELS.find((candidate) => candidate === process.env.ORCH_LOG_LEVEL);
  const log = createLogger(level ?? 'info');
  let config: AgentLoginConfig;
  try {
    config = loadAgentLoginConfig(process.env);
    configureRunnerTls(config.caCertificate);
  } catch (error) {
    log.error('Invalid sign-in configuration', { error: errorMessage(error) });
    process.exitCode = 1;
    return;
  }
  // The CLI inherits this environment: it must not see the sign-in token.
  delete process.env.ORCH_RUNNER_TOKEN;
  delete process.env.ORCH_AGENT_CREDENTIAL_KEY;
  const stop = new AbortController();
  const onSignal = (): void => {
    stop.abort();
  };
  process.once('SIGTERM', onSignal);
  process.once('SIGINT', onSignal);
  try {
    await runAgentLogin(config, log, undefined, process.env, stop.signal);
    process.exitCode = 0;
  } catch (error) {
    log.error('Sign-in failed', { error: errorMessage(error) });
    process.exitCode = 1;
  }
}

/**
 * Makes a disposable CLI home with just the shared sign-in credential.
 * @param home - The account volume, mounted read-only.
 * @param file - The credential file specified at provisioning.
 * @returns The temporary writable home.
 */
async function sharedHome(home: string, file: string): Promise<string> {
  if (file !== '.credentials.json' && file !== 'auth.json')
    throw new Error('Unsupported shared sign-in credential file');
  const source = await open(
    join(home, file),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  const bytes = Buffer.alloc(1024 * 1024 + 1);
  let length = 0;
  try {
    if (!(await source.stat()).isFile()) throw new Error('Invalid shared sign-in credential file');
    while (length < bytes.length) {
      const { bytesRead } = await source.read(bytes, length, bytes.length - length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
  } finally {
    await source.close();
  }
  if (length === 0 || length === bytes.length)
    throw new Error('Invalid shared sign-in credential size');
  const directory = await mkdtemp(join(tmpdir(), 'shared-agent-home-'));
  try {
    await writeFile(join(directory, file), bytes.subarray(0, length), { mode: 0o600 });
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  } finally {
    bytes.fill(0);
  }
  return directory;
}

/**
 * Runs the runner until a termination signal.
 *
 * @returns Resolves once started; the process then lives on the socket and timers.
 */
async function main(): Promise<void> {
  if (isAgentLoginMode(process.env)) {
    await signIn();
    return;
  }
  let config: RunnerConfig;
  let disposableHome: string | undefined;
  let orphanStopMs: number;
  try {
    config = loadConfigFromEnv(process.env);
    orphanStopMs =
      SandboxOrphanStopMinutesSchema.parse(process.env.ORCH_SANDBOX_ORPHAN_STOP_MINUTES ?? 0) *
      60_000;
    configureRunnerTls(config.caCertificate);
    const sharedFile = process.env[SHARED_AGENT_HOME_FILE_ENV];
    if (sharedFile !== undefined && config.agentHome !== undefined) {
      disposableHome = await sharedHome(config.agentHome, sharedFile);
      config = { ...config, agentHome: disposableHome };
    }
  } catch (error) {
    const log = createLogger('info');
    if (error instanceof ConfigError) {
      log.error('Invalid configuration; set the ORCH_* environment variables', {
        problems: error.problems,
      });
    } else {
      log.error('Could not read the configuration', { error: errorMessage(error) });
    }
    process.exitCode = 1;
    return;
  }
  // Agent processes inherit this environment: they must not see the sandbox
  // token, nor the key that opens the agent credential.
  delete process.env.ORCH_RUNNER_TOKEN;
  delete process.env.ORCH_AGENT_CREDENTIAL_KEY;

  const log = createLogger(config.logLevel);
  let stopping = false;
  let receivedSignal = false;
  const suspend = (reason: NodeJS.Signals | 'orphaned'): void => {
    if (reason !== 'orphaned') {
      if (receivedSignal) {
        log.warn('Second signal received; exiting now', { signal: reason });
        process.exit(1);
      }
      receivedSignal = true;
    }
    if (stopping) return;
    stopping = true;
    log.info('Suspending runner', { reason });
    void startup
      .then(() => runner.stop())
      .then(async () => {
        if (disposableHome !== undefined)
          await rm(disposableHome, { recursive: true, force: true });
      })
      .then(
        () => process.exit(SANDBOX_SUSPENDED_EXIT_CODE),
        (error: unknown) => {
          log.error('Graceful stop failed', { error: errorMessage(error) });
          process.exit(1);
        },
      );
  };
  const runner = new Runner({
    config,
    log,
    orphanStop:
      orphanStopMs === 0
        ? undefined
        : {
            timeoutMs: orphanStopMs,
            onTimeout: () => {
              suspend('orphaned');
            },
          },
  });
  const startup = runner.start();
  process.on('SIGTERM', suspend);
  process.on('SIGINT', suspend);

  try {
    await startup;
  } catch (error) {
    log.error('Runner failed to start', { error: errorMessage(error) });
    process.exit(1);
  }
}

switch (process.env.ORCH_AGENT_HOST_ROLE) {
  case 'host':
    await runAgentHost(fileURLToPath(import.meta.url));
    break;
  case 'claude-child':
    await runHostedClaudeProcess();
    break;
  case 'child':
    await runHostedFakeProcess();
    break;
  default:
    await main();
}
