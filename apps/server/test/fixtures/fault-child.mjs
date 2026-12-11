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
import { createDatabase } from '../../dist/db/database.js';

const logger = new JsonLogger('error');

if (process.argv[2] === 'upgrade') {
  // A malformed upgrade request whose URL cannot be parsed.
  const server = createServer();
  const gateway = new RunnerGateway(
    null,
    { subscribe: () => () => undefined },
    { authenticateRunner: async () => undefined },
    null,
    null,
    logger,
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
} else {
  throw new Error('Unknown fault mode');
}
