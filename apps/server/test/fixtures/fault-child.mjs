// Child process for fault-tolerance tests: a crash here must not kill Vitest.
// Imports the built server (run `pnpm build` first). Never starts an agent and
// never reads credentials. Exits 0 when the process survived the fault.
import 'reflect-metadata';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import pg from 'pg';
import { CompiledQuery } from 'kysely';
import { RunnerGateway } from '../../dist/runner-gateway/runner-gateway.js';
import { JsonLogger } from '../../dist/common/logger.js';
import { loadConfig } from '../../dist/config/config.js';
import { createDatabase } from '../../dist/db/database.js';
import { Metrics } from '../../dist/observability/metrics.js';

const logger = new JsonLogger('error');

if (process.argv[2] === 'upgrade') {
  // A malformed upgrade request whose URL cannot be parsed.
  const server = createServer();
  const gateway = new RunnerGateway(
    null,
    { subscribe: () => () => undefined },
    { authorizeRunner: async () => ({ ok: false, code: 'unauthorized' }) },
    null,
    null,
    null, // JobsService is unused before a runner connects.
    loadConfig({
      ORCH_DATABASE_URL: process.env.FAULT_TEST_DATABASE_URL,
      ORCH_RUNNER_TLS_MODE: 'off',
    }),
    logger,
    null,
    null,
    null,
    new Metrics(),
    // ServerInstances: only told about rejoins.
    { onRejoin: () => undefined },
    { allows: () => true },
    null, // AgentCredentialsService is unused for malformed upgrades.
  );
  gateway.attach(server);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const closed = new Promise((resolve) => {
    const client = connect(server.address().port, '127.0.0.1', () => {
      client.write(
        'GET //[ HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n',
      );
    });
    client.on('error', () => undefined);
    client.on('close', resolve);
  });
  await closed;
  gateway.close();
  server.close();
  process.exit(0);
} else if (process.argv[2] === 'pool') {
  // An idle pooled connection is terminated by the database; the pool must
  // survive and serve the next query on a new connection.
  const url = process.env.FAULT_TEST_DATABASE_URL;
  if (!url) throw new Error('FAULT_TEST_DATABASE_URL required');
  const db = createDatabase(url, 1, logger);
  const result = await db.executeQuery(CompiledQuery.raw('select pg_backend_pid() as pid'));
  const control = new pg.Client({ connectionString: url });
  await control.connect();
  await control.query('select pg_terminate_backend($1)', [result.rows[0].pid]);
  await control.end();
  await new Promise((resolve) => setTimeout(resolve, 500));
  const after = await db.executeQuery(CompiledQuery.raw('select 1 as ok'));
  await db.destroy();
  process.exit(after.rows[0].ok === 1 ? 0 : 3);
} else if (process.argv[2] === 'busy') {
  // The database terminates a connection while a transaction holds it, between
  // two queries (no query active): pg emits 'error' on the checked-out client.
  const url = process.env.FAULT_TEST_DATABASE_URL;
  if (!url) throw new Error('FAULT_TEST_DATABASE_URL required');
  const db = createDatabase(url, 1, logger);
  const control = new pg.Client({ connectionString: url });
  await control.connect();
  let failed = false;
  try {
    await db.transaction().execute(async (tx) => {
      const result = await tx.executeQuery(CompiledQuery.raw('select pg_backend_pid() as pid'));
      await control.query('select pg_terminate_backend($1)', [result.rows[0].pid]);
      await new Promise((resolve) => setTimeout(resolve, 500));
      await tx.executeQuery(CompiledQuery.raw('select 1'));
    });
  } catch {
    failed = true;
  }
  await control.end();
  const after = await db.executeQuery(CompiledQuery.raw('select 1 as ok'));
  await db.destroy();
  process.exit(failed && after.rows[0].ok === 1 ? 0 : 3);
} else {
  throw new Error('Unknown fault mode');
}
