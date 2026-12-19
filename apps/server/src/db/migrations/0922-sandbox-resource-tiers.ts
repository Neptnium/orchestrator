import { sql, type Kysely } from 'kysely';

/**
 * Splits the CPU and memory of `sandboxResources` into explicit tiers and
 * records on each resize request the tiers it was decided under.
 *
 * Before, one `cpus`/`memoryBytes` pair meant a different thing per scope.
 * The mapping keeps every installation's effective limits:
 * - instance: the starting cap and the automatic approval ceiling. It becomes
 *   `autoApproveMax`. The default stays unset, so it is the environment's
 *   starting value capped by `autoApproveMax`, as before.
 * - organization: the starting cap and the hard cap. It becomes `approvalMax`,
 *   which also caps the default and the automatic maximum.
 * - project: the starting cap and the automatic approval ceiling. It becomes
 *   `default` and `autoApproveMax`.
 * `diskBytes` and `pidsLimit` keep their place.
 * @param db - Migration connection.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table resource_requests add column tiers jsonb;

    create function pg_temp.compute_of(limits jsonb) returns jsonb language sql immutable as $$
      select nullif(jsonb_strip_nulls(jsonb_build_object(
        'cpus', limits -> 'cpus', 'memoryBytes', limits -> 'memoryBytes'
      )), '{}'::jsonb)
    $$;

    create function pg_temp.split_tiers(limits jsonb, tiers text[]) returns jsonb
    language sql immutable as $$
      select nullif(
        (limits - 'cpus' - 'memoryBytes') || coalesce((
          select jsonb_object_agg(tier, pg_temp.compute_of(limits))
          from unnest(tiers) as tier
          where pg_temp.compute_of(limits) is not null
        ), '{}'::jsonb),
        '{}'::jsonb
      )
    $$;

    update instance_policy_defaults
    set policy = case
      when pg_temp.split_tiers(policy -> 'sandboxResources', array['autoApproveMax']) is null
        then policy - 'sandboxResources'
      else jsonb_set(policy, '{sandboxResources}',
        pg_temp.split_tiers(policy -> 'sandboxResources', array['autoApproveMax']))
    end
    where jsonb_typeof(policy -> 'sandboxResources') = 'object';

    update organizations
    set policy = case
      when pg_temp.split_tiers(policy -> 'sandboxResources', array['approvalMax']) is null
        then policy - 'sandboxResources'
      else jsonb_set(policy, '{sandboxResources}',
        pg_temp.split_tiers(policy -> 'sandboxResources', array['approvalMax']))
    end
    where jsonb_typeof(policy -> 'sandboxResources') = 'object';

    update projects
    set settings = case
      when pg_temp.split_tiers(settings -> 'sandboxResources', array['default', 'autoApproveMax']) is null
        then settings - 'sandboxResources'
      else jsonb_set(settings, '{sandboxResources}',
        pg_temp.split_tiers(settings -> 'sandboxResources', array['default', 'autoApproveMax']))
    end
    where jsonb_typeof(settings -> 'sandboxResources') = 'object';
  `.execute(db);
}
