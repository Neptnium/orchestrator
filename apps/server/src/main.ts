import { JsonLogger } from './common/logger.js';
import { loadConfig, retiredAgentHostVariables } from './config/config.js';
import { startUpRefusals } from './config/legacy-environment.js';
import { readImportMarks, startUpNotices } from './config/start-up-notices.js';
import { tracingLogFields } from './observability/observability-config.js';
import type { TracingHandle } from './observability/tracing-sdk.js';
import { DockerSandboxProvider } from './sandbox/docker-sandbox-provider.js';
import { KubernetesSandboxProvider } from './sandbox/kubernetes-sandbox-provider.js';
import { SandboxesService } from './sandboxes/sandboxes.service.js';
import { startServer } from './server.js';

/*
 * Process entry point: reads the configuration, selects the interface
 * implementations, starts tracing when configured, starts the server and
 * stops it cleanly on SIGTERM/SIGINT (docker stop, docker compose restart),
 * suspending sandboxes when configured and exporting the spans still queued.
 * After a crash, runners can keep working and resend buffered events when
 * the server comes back.
 */

/** A shutdown that takes longer exits with status 1. */
const SHUTDOWN_DEADLINE_MS = 28_000;
/** Leaves time for the server to close before the process deadline. */
const SANDBOX_SHUTDOWN_BUDGET_MS = 20_000;
/** Time for the queued spans to reach the collector. */
const TRACE_FLUSH_BUDGET_MS = 3_000;

const config = loadConfig(process.env);
const logger = new JsonLogger(config.logLevel);
const retired = retiredAgentHostVariables(process.env);
if (retired.length > 0) {
  logger.warn('the agent host execution mode was removed: these variables are ignored', {
    variables: retired,
  });
}
// Variables that left the environment do not stop the server. Once per
// start it says which ones still apply for now, which values it refused (an
// error while the environment would still have decided) and which it ignores.
const imported = await readImportMarks(config.databaseUrl);
for (const notice of startUpNotices(process.env, config, imported)) {
  logger[notice.level](notice.message, notice.fields);
}
// The exception: a value that decides where data goes, who may sign in or
// how sandboxes are isolated, is not valid, and has no default at least as
// strict, while the environment still decides it. The previous release
// refused it the same way. Stopping here, before the server runs its
// imports, stores nothing: correcting the variable and starting again works.
const refusals = startUpRefusals(process.env, imported);
if (refusals.length > 0) throw new Error(`Invalid configuration: ${refusals.join('; ')}`);
let tracing: TracingHandle | null = null;
if (config.tracing !== null) {
  // Loaded only when configured: without an endpoint the SDK is never imported.
  const { startTracing } = await import('./observability/tracing-sdk.js');
  tracing = startTracing(config.tracing);
  logger.info('exporting traces', tracingLogFields(config.tracing));
}
const provider =
  config.sandbox.provider === 'kubernetes'
    ? new KubernetesSandboxProvider(config.sandbox.kubernetes)
    : new DockerSandboxProvider({
        dockerHost: config.sandbox.dockerHost,
        network: config.sandbox.network,
        restrictedNetwork: config.sandbox.restrictedNetwork,
        instanceId: config.instanceId,
        logger: logger.child('docker'),
      });

const server = await startServer(config, provider, logger);

let stopping = false;
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    logger.info('shutting down', { signal });
    const deadline = Date.now() + SHUTDOWN_DEADLINE_MS;
    const force = setTimeout(() => process.exit(1), SHUTDOWN_DEADLINE_MS);
    force.unref();
    // What is left of the deadline, at most the budget; a collector that is
    // down or slow never changes the exit status (the handle never rejects).
    const flushTraces = async (): Promise<void> => {
      const left = deadline - Date.now() - 500;
      await tracing?.shutdown(Math.max(0, Math.min(TRACE_FLUSH_BUDGET_MS, left)));
    };
    const suspendSandboxes = async (): Promise<void> => {
      const stop = new AbortController();
      const budget = setTimeout(() => {
        stop.abort();
      }, SANDBOX_SHUTDOWN_BUDGET_MS);
      const expired = new Promise<void>((resolve) => {
        stop.signal.addEventListener(
          'abort',
          () => {
            resolve();
          },
          { once: true },
        );
      });
      try {
        await Promise.race([
          server.app.get(SandboxesService).suspendOnShutdown(stop.signal),
          expired,
        ]);
      } catch (error) {
        logger.warn('could not suspend sandboxes during shutdown', { error: String(error) });
      } finally {
        clearTimeout(budget);
      }
    };
    void suspendSandboxes()
      .then(() => server.close())
      .then(
        async () => {
          await flushTraces();
          process.exit(0);
        },
        async (error: unknown) => {
          logger.error('shutdown failed', { error: String(error) });
          await flushTraces();
          process.exit(1);
        },
      );
  });
}
