import { connectableAddresses } from './addresses.js';
import { loadProxyConfig } from './config.js';
import { DecisionCache, serverDecide } from './decisions.js';
import { jsonLogger } from './log.js';
import { createEgressProxy } from './proxy.js';

/*
 * Process entry point of the egress proxy image: reads the configuration,
 * starts listening, and stops cleanly on SIGTERM/SIGINT. Restricted
 * sandboxes reach the internet only through it (docs/docker.md, "Network
 * egress").
 */

const config = loadProxyConfig(process.env);
const log = jsonLogger(config.logLevel);
const decisions = new DecisionCache(serverDecide(config.decisionUrl, config.tokenFile));
const proxy = createEgressProxy({
  decide: decisions.decide,
  canConnect: connectableAddresses(config.privateNetworks),
  log,
});

proxy.server.listen(config.port, config.listenHost, () => {
  log.info('egress proxy listening', {
    host: config.listenHost,
    port: config.port,
    decisions: config.decisionUrl,
  });
});

let stopping = false;
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    log.info('egress proxy stopping', { signal });
    const force = setTimeout(() => process.exit(1), 5_000);
    force.unref();
    void proxy.close().then(() => process.exit(0));
  });
}
