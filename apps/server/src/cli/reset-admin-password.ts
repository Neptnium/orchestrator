/*
 * Resets an account's password and revokes its login sessions.
 *
 *   docker compose -f deploy/compose/docker-compose.yml exec -T server \
 *     node dist/cli/reset-admin-password.js admin@example.com
 *
 * Reads the new password from the first line of stdin (never from the command
 * line, which shells and `ps` can record). Needs ORCH_DATABASE_URL only.
 */
import { createInterface } from 'node:readline';
import { resetUserPassword } from '../auth/password-reset.js';
import { createDatabase } from '../db/database.js';

const email = process.argv[2];
const url = process.env.ORCH_DATABASE_URL;
if (email === undefined || url === undefined || url === '') {
  process.stderr.write(
    'Usage: ORCH_DATABASE_URL=... node dist/cli/reset-admin-password.js <email> < password\n',
  );
  process.exit(2);
}
if (process.stdin.isTTY) process.stderr.write('New password: ');
const lines = createInterface({ input: process.stdin, terminal: false });
const password = await new Promise<string>((resolve) => {
  lines.once('line', resolve);
  lines.once('close', () => {
    resolve('');
  });
});
lines.close();

const db = createDatabase(url, 1);
try {
  const { revokedSessions, audited } = await resetUserPassword(db, email, password);
  process.stdout.write(
    `Password reset for ${email}; ${String(revokedSessions)} login session(s) revoked.\n`,
  );
  if (!audited)
    process.stderr.write('Warning: the reset could not be recorded in the audit log.\n');
  process.exitCode = 0;
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
} finally {
  await db.destroy();
}
