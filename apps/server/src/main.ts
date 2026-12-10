import { JsonLogger } from './common/logger.js';
import { loadConfig } from './config/config.js';
import { DockerSandboxProvider } from './sandbox/docker-sandbox-provider.js';
import { startServer } from './server.js';

/*
 * Process entry point: reads the configuration, selects the interface
 * implementations, starts the server and stops it cleanly on SIGTERM/SIGINT
 * (docker stop, docker compose restart). Runners keep working while the
 * server is down and resend their buffered events when it is back.
 */

const config = loadConfig(process.env);
const logger = new JsonLogger(config.logLevel);
const provider = new DockerSandboxProvider({
  dockerHost: config.sandbox.dockerHost,
  network: config.sandbox.network,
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
    const force = setTimeout(() => process.exit(1), 8_000);
    force.unref();
    server.close().then(
      () => process.exit(0),
      (error: unknown) => {
        logger.error('shutdown failed', { error: String(error) });
        process.exit(1);
      },
    );
  });
}
