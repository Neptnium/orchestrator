/**
 * Entry point of the sandbox runner (`node /opt/runner/runner.mjs`): reads
 * the configuration from the environment, starts the {@link Runner} and stops
 * it gracefully on SIGTERM or SIGINT.
 *
 * @packageDocumentation
 */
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
  try {
    config = loadConfigFromEnv(process.env);
    configureRunnerTls(config.caCertificate);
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
  const runner = new Runner({ config, log });

  let stopping = false;
  const shutdown = (signal: NodeJS.Signals): void => {
    if (stopping) {
      log.warn('Second signal received; exiting now', { signal });
      process.exit(1);
    }
    stopping = true;
    log.info('Signal received; stopping', { signal });
    runner.stop().then(
      () => process.exit(0),
      (error: unknown) => {
        log.error('Graceful stop failed', { error: errorMessage(error) });
        process.exit(1);
      },
    );
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);

  try {
    await runner.start();
  } catch (error) {
    log.error('Runner failed to start', { error: errorMessage(error) });
    process.exit(1);
  }
}

await main();
