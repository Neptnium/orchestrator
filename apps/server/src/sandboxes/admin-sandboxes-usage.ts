import type { RunnerResourceUsageMessage } from '@app/protocol';
import { sql } from 'kysely';
import type { DbOrTx } from '../db/database.js';

/**
 * Stores a runner's `resources.usage` sample as its sandbox's latest one.
 *
 * @remarks
 * One row per sandbox, replaced in place: the screen shows the latest
 * sample only, and Postgres stays the only place it lives. A sample of a
 * generation the sandbox has left (a runner replaced after a wake) is
 * dropped. The server's clock stamps the sample.
 *
 * @param db - Database.
 * @param grant - Sandbox and generation of the runner connection.
 * @param sample - The message.
 */
export async function recordSandboxUsage(
  db: DbOrTx,
  grant: { sandboxId: string; generation: number },
  sample: RunnerResourceUsageMessage,
): Promise<void> {
  await sql`
    insert into sandbox_resource_usage
      (sandbox_id, generation, cpu_cores, memory_bytes, memory_limit_bytes, cpu_limit_cores, sampled_at)
    select id, generation, ${sample.cpuCores}, ${sample.memoryBytes}, ${sample.memoryLimitBytes},
      ${sample.cpuLimitCores}, clock_timestamp()
    from sandboxes where id = ${grant.sandboxId} and generation = ${grant.generation}
    on conflict (sandbox_id) do update set
      generation = excluded.generation,
      cpu_cores = excluded.cpu_cores,
      memory_bytes = excluded.memory_bytes,
      memory_limit_bytes = excluded.memory_limit_bytes,
      cpu_limit_cores = excluded.cpu_limit_cores,
      sampled_at = excluded.sampled_at
  `.execute(db);
}
