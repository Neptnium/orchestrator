import pg from 'pg';

/**
 * Runs work on a new Postgres connection of its own, every step bounded.
 *
 * @remarks
 * For the probes and the metrics scrapes, which must never wait on, or take
 * a connection from, the pool that the application's requests and pg-boss
 * use: a pool checkout has no deadline, and a statement timeout only starts
 * once a connection is checked out. Here connecting (the startup handshake
 * included) and each query take at most `timeoutMs`, enforced by the client
 * and, for queries, by Postgres too (`statement_timeout`, lock waits
 * included), and the whole work at most twice that. The connection is closed
 * without waiting, so a connection that stopped answering never delays the
 * caller.
 *
 * @param connectionString - Postgres connection string.
 * @param timeoutMs - Limit of connecting and of each query.
 * @param work - What to do with the connected client.
 * @returns What the work returns.
 * @throws Error when connecting or the work fails or takes too long.
 */
export async function withShortLivedClient<T>(
  connectionString: string,
  timeoutMs: number,
  work: (client: pg.Client) => Promise<T>,
): Promise<T> {
  const client = new pg.Client({
    connectionString,
    connectionTimeoutMillis: timeoutMs,
    query_timeout: timeoutMs,
    statement_timeout: timeoutMs,
  });
  // A connection that dies fails the work; it must not be an uncaught error.
  client.on('error', () => undefined);
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      client.connect().then(() => work(client)),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error('Database work timed out'));
        }, 2 * timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    client.end().catch(() => undefined);
  }
}
