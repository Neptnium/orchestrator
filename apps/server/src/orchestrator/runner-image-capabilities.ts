import { decideWorkerPromptSupport, type OrchestratorToolDecision } from '@app/protocol';
import { sql } from 'kysely';
import type { DbOrTx } from '../db/database.js';

/*
 * Which configured sandbox images run a runner that accepts orchestrator
 * prompts. The runner announces its capabilities at each hello; the server
 * keeps the last announcement per image reference in Postgres
 * (`runner_image_capabilities`) and reads it before it starts a worker whose
 * first prompt comes from an orchestrator. This replaces the
 * `ORCH_ORCHESTRATOR_PROMPT_RUNNER_IMAGES` allowlist.
 */

/**
 * Start-up warning of a server that still sets the retired
 * `ORCH_ORCHESTRATOR_PROMPT_RUNNER_IMAGES`.
 */
export const RETIRED_PROMPT_RUNNER_IMAGES_WARNING =
  'ORCH_ORCHESTRATOR_PROMPT_RUNNER_IMAGES is ignored: the server remembers, per sandbox image, ' +
  'whether its runner announced orchestrator prompt support when it connected. Remove the variable.';

/**
 * Stores the capabilities a runner announced for the image of its sandbox.
 *
 * @remarks
 * Only for a sandbox that runs the configured image itself: a sandbox with a
 * project image (`image_source`) keeps the configured reference in
 * `sandboxes.image` but runs another image, so its runner says nothing about
 * the configured one. The last hello wins, so a rebuilt tag is learned again.
 *
 * @param db - Connection or transaction.
 * @param image - Configured image reference of the sandbox.
 * @param capabilities - Capabilities of the hello.
 */
export async function recordRunnerImageCapabilities(
  db: DbOrTx,
  image: string,
  capabilities: readonly string[],
): Promise<void> {
  await db
    .insertInto('runner_image_capabilities')
    .values({ image, capabilities: [...capabilities] })
    .onConflict((conflict) =>
      conflict.column('image').doUpdateSet({
        capabilities: (eb) => eb.ref('excluded.capabilities'),
        announced_at: sql<Date>`now()`,
      }),
    )
    .execute();
}

/**
 * Reads the last announced capabilities of some images.
 *
 * @param db - Connection or transaction.
 * @param images - Configured image references.
 * @returns Capabilities by image; an image never seen has no entry.
 */
export async function readRunnerImageCapabilities(
  db: DbOrTx,
  images: readonly string[],
): Promise<Map<string, readonly string[]>> {
  if (images.length === 0) return new Map();
  const rows = await db
    .selectFrom('runner_image_capabilities')
    .select(['image', 'capabilities'])
    .where('image', 'in', [...new Set(images)])
    .execute();
  return new Map(rows.map((row) => [row.image, row.capabilities]));
}

/**
 * Decides, before a worker starts, whether its image's runner can take an
 * orchestrator prompt.
 *
 * @remarks
 * An image no runner has announced yet is started once (learn): the gateway
 * checks the connected runner's own announcement again before it delivers
 * the first prompt, and a refused first prompt ends as a failed worker start
 * with a notice to the orchestrator. Refusing unknown images instead would
 * block every first worker of a new installation or a new image tag. An
 * image whose last announcement lacks the capability is refused at once.
 *
 * @param capabilities - Last announcement of the image, or undefined when
 *   it was never seen.
 * @returns The decision.
 */
export function decideImagePromptSupport(
  capabilities: readonly string[] | undefined,
): OrchestratorToolDecision {
  return capabilities === undefined ? { allowed: true } : decideWorkerPromptSupport(capabilities);
}
