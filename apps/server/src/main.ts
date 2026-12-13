import { JsonLogger } from './common/logger.js';
import { loadConfig } from './config/config.js';
import { tracingLogFields } from './observability/observability-config.js';
import type { TracingHandle } from './observability/tracing-sdk.js';
import { DockerSandboxProvider } from './sandbox/docker-sandbox-provider.js';
import { KubernetesSandboxProvider } from './sandbox/kubernetes-sandbox-provider.js';
import { startServer } from './server.js';

/*
 * Process entry point: reads the configuration, selects the interface
 * implementations, starts tracing when configured, starts the server and
 * stops it cleanly on SIGTERM/SIGINT (docker stop, docker compose restart),
 * exporting the spans still queued. Runners keep working while the server is
 * down and resend their buffered events when it is back.
 */

/** A shutdown that takes longer exits with status 1. */
const SHUTDOWN_DEADLINE_MS = 8_000;
/** Most of that deadline the queued spans get to reach the collector. */
const TRACE_FLUSH_BUDGET_MS = 3_000;

const config = loadConfig(process.env);
const logger = new JsonLogger(config.logLevel);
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
    server.close().then(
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
