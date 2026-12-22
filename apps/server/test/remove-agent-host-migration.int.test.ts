import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { Migrator } from 'kysely/migration';
import { expect, it } from 'vitest';
import { createDatabase, migrateToLatest } from '../src/db/database.js';
import { migrationProvider } from '../src/db/migration-provider.js';
import { createTestDatabase } from './harness.js';

const removal = '0942-remove-agent-host';

it('returns hosted sessions to their sandbox and drops what only the agent host mode used', async () => {
  const database = await createTestDatabase();
  const db = createDatabase(database.url);
  try {
    const migrations = await migrationProvider.getMigrations();
    const prior = Object.fromEntries(Object.entries(migrations).filter(([name]) => name < removal));
    const migrator = new Migrator({
      db,
      provider: { getMigrations: () => Promise.resolve(prior) },
    });
    expect((await migrator.migrateToLatest()).error).toBeUndefined();

    const ownerId = randomUUID();
    const organizationId = randomUUID();
    const projectId = randomUUID();
    const sandboxId = randomUUID();
    await sql`insert into organizations (id, name, slug, is_default, policy)
      values (${organizationId}, 'Hosted', 'hosted', true, ${JSON.stringify({
        allowedAgentExecutionModes: ['agent_host'],
        allowedAgents: ['fake'],
      })}::jsonb)`.execute(db);
    await sql`insert into users (id, email, password_hash, current_organization_id)
      values (${ownerId}, 'hosted-migration@example.com', 'x', ${organizationId})`.execute(db);
    await sql`insert into projects
      (id, organization_id, owner_id, name, repo_url, default_branch, branch_prefix, color,
        initial, settings)
      values (${projectId}, ${organizationId}, ${ownerId}, 'hosted', 'https://example.com/a.git',
        'main', 'orch', '#7b61ff', 'h',
        ${JSON.stringify({ agentExecutionMode: 'agent_host', shareOrchestratorSandbox: true })}::jsonb)`.execute(
      db,
    );
    const otherSandboxId = randomUUID();
    for (const id of [sandboxId, otherSandboxId]) {
      await sql`insert into sandboxes (id, organization_id, project_id, owner_id, status, provider, image)
        values (${id}, ${organizationId}, ${projectId}, ${ownerId}, 'sleeping', 'docker',
          'orch-sandbox:0.1.0')`.execute(db);
    }
    const session = async (driver: string, mode: string, sandbox = sandboxId) => {
      const id = randomUUID();
      await sql`insert into sessions
        (id, owner_id, name, driver, status, project_id, role, sandbox_id, agent_execution_mode)
        values (${id}, ${ownerId}, ${`s-${id.slice(0, 8)}`}, ${driver}, 'ready', ${projectId},
          'worker', ${sandbox}, ${mode})`.execute(db);
      return id;
    };
    const hostedFake = await session('fake', 'agent_host');
    const hostedClaude = await session('claude-code', 'agent_host');
    const inSandbox = await session('fake', 'in_sandbox', otherSandboxId);
    const turnId = randomUUID();
    const hostId = randomUUID();
    await sql`insert into agent_host_turns
      (session_id, turn_id, sandbox_id, runner_connection_id, generation, prompt, queued_at,
        expires_at, host_id)
      values (${hostedClaude}, ${turnId}, ${sandboxId}, ${randomUUID()}, 1, 'hello', now(),
        now() + interval '1 minute', ${hostId})`.execute(db);
    const token = async (session: string, lease: { turnId: string; hostId: string } | null) => {
      const hash = randomUUID();
      await sql`insert into model_gateway_tokens
        (token_hash, session_id, api, sandbox_id, generation, peer_address, expires_at,
          host_turn_id, host_connection_id)
        values (${hash}, ${session}, 'anthropic', ${sandboxId}, 1, '10.0.0.2',
          now() + interval '1 hour', ${lease?.turnId ?? null}, ${lease?.hostId ?? null})`.execute(
        db,
      );
      return hash;
    };
    await token(hostedClaude, { turnId, hostId });
    const sandboxToken = await token(inSandbox, null);
    const attach = {
      kind: 'session.attach',
      commandId: randomUUID(),
      sessionId: hostedFake,
      name: 'hosted',
      driver: 'fake',
      agentExecutionMode: 'agent_host',
      repoUrl: null,
      nextSeq: 2,
    };
    await sql`insert into runner_commands (id, sandbox_id, session_id, kind, command)
      values (${attach.commandId}, ${sandboxId}, ${hostedFake}, 'session.attach',
        ${JSON.stringify(attach)}::jsonb)`.execute(db);
    await sql`insert into runner_tokens (token_hash, sandbox_id, generation, scopes)
      values ('hosted-token', ${sandboxId}, 1, ${['events', 'git', 'agent_host']})`.execute(db);

    expect(await migrateToLatest(db)).toContain(removal);

    const sessions = await sql<{ id: string; agent_execution_mode: string }>`
      select id, agent_execution_mode from sessions`.execute(db);
    expect(
      Object.fromEntries(sessions.rows.map((row) => [row.id, row.agent_execution_mode])),
    ).toEqual({
      [hostedFake]: 'in_sandbox',
      [hostedClaude]: 'in_sandbox',
      [inSandbox]: 'in_sandbox',
    });
    // Only the sandbox started for hosted sessions takes the configured image at its next start.
    const refresh = await sql<{ id: string; refresh_image: boolean }>`
      select id, refresh_image from sandboxes`.execute(db);
    expect(Object.fromEntries(refresh.rows.map((row) => [row.id, row.refresh_image]))).toEqual({
      [sandboxId]: true,
      [otherSandboxId]: false,
    });

    const policy = await sql<{ policy: unknown }>`
      select policy from organizations where id = ${organizationId}`.execute(db);
    expect(policy.rows[0]?.policy).toEqual({ allowedAgents: ['fake'] });
    const settings = await sql<{ settings: unknown }>`
      select settings from projects where id = ${projectId}`.execute(db);
    expect(settings.rows[0]?.settings).toEqual({ shareOrchestratorSandbox: true });
    const commands = await sql<{ command: unknown }>`
      select command from runner_commands where id = ${attach.commandId}`.execute(db);
    const { agentExecutionMode: _dropped, ...stripped } = attach;
    expect(commands.rows[0]?.command).toEqual(stripped);
    const scopes = await sql<{ scopes: string[] }>`
      select scopes from runner_tokens where token_hash = 'hosted-token'`.execute(db);
    expect(scopes.rows[0]?.scopes).toEqual(['events', 'git']);
    const tokens = await sql<{ token_hash: string }>`
      select token_hash from model_gateway_tokens`.execute(db);
    expect(tokens.rows.map(({ token_hash }) => token_hash)).toEqual([sandboxToken]);

    const mailboxes = await sql<{ count: string }>`
      select count(*)::text as count from agent_host_turns`.execute(db);
    expect(mailboxes.rows[0]?.count).toBe('0');

    // The legacy schema stays for a server of the previous version during a
    // rolling upgrade: it still writes the mode and reads the token columns.
    await sql`insert into sessions
      (id, owner_id, name, driver, status, project_id, role, sandbox_id, agent_execution_mode)
      values (${randomUUID()}, ${ownerId}, 'old replica', 'fake', 'ready', ${projectId}, 'worker',
        ${otherSandboxId}, 'in_sandbox')`.execute(db);
    const legacy = await sql<{ count: string }>`
      select count(*)::text as count from model_gateway_tokens
      where host_turn_id is null and host_connection_id is null`.execute(db);
    expect(legacy.rows[0]?.count).toBe('1');
    expect(await migrateToLatest(db)).toEqual([]);
  } finally {
    await db.destroy();
    await database.drop();
  }
});
