import { Inject, Injectable } from '@nestjs/common';
import {
  agentCredentialAad,
  type AgentCredentialErrorCode,
  AgentCredentialPayloadSchema,
  type AgentCredentialVariable,
  AgentDriverIdSchema,
  isTerminalSessionStatus,
  type SealedAgentCredential,
} from '@app/protocol';
import { JsonLogger, LOGGER } from '../common/logger.js';
import { secrets } from '../common/secrets.js';
import { DATABASE, type Db } from '../db/database.js';
import { CommandsService } from '../sessions/commands.service.js';
import type { SandboxRow } from '../db/schema.js';
import {
  type AgentCredential,
  AGENT_CREDENTIAL_PROVIDER,
  type AgentCredentialProvider,
  AgentCredentialNotConfigured,
} from './agent-credential-provider.js';
import { sealAgentCredential } from './credential-seal.js';

/** Message of each refusal; none quotes a value. */
const REFUSAL_MESSAGES: Readonly<Record<AgentCredentialErrorCode, string>> = {
  unauthorized: 'Missing or invalid runner token',
  token_superseded: 'The runner token belongs to an earlier generation of its sandbox',
  insufficient_scope: 'The runner token lacks the agent_credential scope',
  not_found: 'No such session for this runner',
  session_closed: 'The session ended or is stopping',
  not_configured: 'The server has no credential for this agent',
  no_sandbox_key: 'This sandbox has no key to receive the agent credential; restart the session',
  internal: 'The agent credential cannot be read now; ask again',
};

/** Refusal of the agent credential route, with its protocol code. */
export class AgentCredentialRefusal extends Error {
  /**
   * Builds the refusal.
   *
   * @param code - The `AgentCredentialError` code.
   * @param message - Reason for the user; the code's generic message by default.
   */
  constructor(
    readonly code: AgentCredentialErrorCode,
    message: string = REFUSAL_MESSAGES[code],
  ) {
    super(message);
    this.name = 'AgentCredentialRefusal';
  }
}

/**
 * Serves the agent credential of a runner's session.
 *
 * @remarks
 * docs/protocol.md, "Agent credential". The credential comes from the
 * {@link AgentCredentialProvider} on every request and is never stored:
 * not in the database, an event, a runner command or a log line (only the
 * request id, the session, the driver and the variable names are logged).
 */
@Injectable()
export class AgentCredentialsService {
  private readonly logger: JsonLogger;

  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(CommandsService) private readonly commands: CommandsService,
    @Inject(AGENT_CREDENTIAL_PROVIDER) private readonly provider: AgentCredentialProvider,
    @Inject(LOGGER) logger: JsonLogger,
  ) {
    this.logger = logger.child('agent-credentials');
  }

  /**
   * Returns the agent credential of a session of the calling runner's
   * sandbox, sealed to that sandbox's key.
   *
   * @remarks
   * Every value is registered with the redactor before it is sealed. The
   * answer never holds a value in clear: only the sandbox's private key,
   * which never leaves its container's environment, opens it.
   *
   * @param sandbox - Sandbox of the authenticated runner, with its public key
   *   and what its runner announced.
   * @param runner - The generation of the runner's token, and the address it
   *   asked from (already checked against its sandbox's).
   * @param sessionId - Session whose agent the runner starts.
   * @param requestId - The request's correlation id, sealed with the answer.
   * @returns The sealed credential; null when the driver needs none.
   * @throws AgentCredentialRefusal `not_found` (not this sandbox's session),
   *   `session_closed` (ended, stopping, or with a detach queued), `not_configured` (the driver needs a
   *   credential the server does not have, with the provider's reason),
   *   `no_sandbox_key` (a sandbox created without a key) or `internal` (an
   *   unknown driver, or variables the protocol refuses).
   */
  async forRunner(
    sandbox: Pick<SandboxRow, 'id' | 'agent_credential_key' | 'runner_capabilities'>,
    runner: { generation: number; peerAddress: string },
    sessionId: string,
    requestId: string,
  ): Promise<SealedAgentCredential | null> {
    const session = await this.db
      .selectFrom('sessions')
      .select(['driver', 'status', 'owner_id'])
      .where('id', '=', sessionId)
      .where('sandbox_id', '=', sandbox.id)
      .executeTakeFirst();
    const fields = { requestId, sandboxId: sandbox.id, sessionId };
    if (session === undefined) throw this.refuse(new AgentCredentialRefusal('not_found'), fields);
    // Not once a stop is queued either: Cleanup still runs in the sandbox, and
    // its output must not carry a value the runner never registered.
    if (
      isTerminalSessionStatus(session.status) ||
      session.status === 'stopping' ||
      (await this.commands.findDetach(this.db, sessionId)) !== undefined
    ) {
      throw this.refuse(new AgentCredentialRefusal('session_closed'), fields);
    }
    const driver = AgentDriverIdSchema.safeParse(session.driver);
    if (!driver.success) throw this.refuse(new AgentCredentialRefusal('internal'), fields);

    let credential: AgentCredential;
    try {
      credential = await this.provider.credentialFor({
        sessionId,
        driver: driver.data,
        ownerId: session.owner_id,
        sandbox: {
          id: sandbox.id,
          generation: runner.generation,
          runnerCapabilities: sandbox.runner_capabilities,
        },
        peerAddress: runner.peerAddress,
      });
    } catch (error) {
      if (!(error instanceof AgentCredentialNotConfigured)) throw error;
      throw this.refuse(new AgentCredentialRefusal('not_configured', error.message), {
        ...fields,
        driver: driver.data,
      });
    }
    const variables: AgentCredentialVariable[] = credential.variables;
    // Before anything else can see them.
    for (const { value } of variables) secrets.add(value);
    const served = {
      ...fields,
      driver: driver.data,
      names: variables.map(({ name }) => name),
      ...(credential.modelGateway === undefined
        ? {}
        : { modelGateway: credential.modelGateway.api }),
    };
    if (variables.length === 0) {
      this.logger.info('agent credential served', served);
      return null;
    }
    const payload = AgentCredentialPayloadSchema.safeParse({
      variables,
      ...(credential.modelGateway === undefined ? {} : { modelGateway: credential.modelGateway }),
    });
    if (!payload.success) {
      // A value too short to redact, a name the runner would refuse: never answered.
      throw this.refuse(new AgentCredentialRefusal('internal'), { ...fields, driver: driver.data });
    }
    if (sandbox.agent_credential_key === null) {
      throw this.refuse(new AgentCredentialRefusal('no_sandbox_key'), {
        ...fields,
        driver: driver.data,
      });
    }
    const sealed = sealAgentCredential(
      sandbox.agent_credential_key,
      payload.data,
      agentCredentialAad(sessionId, requestId),
    );
    this.logger.info('agent credential served', served);
    return sealed;
  }

  /**
   * Logs a refusal (its code, never a value) and returns it.
   *
   * @param refusal - The refusal.
   * @param fields - Request id, sandbox, session and driver when known.
   * @returns The refusal, to throw.
   */
  private refuse(
    refusal: AgentCredentialRefusal,
    fields: Record<string, string>,
  ): AgentCredentialRefusal {
    this.logger.warn('agent credential refused', { ...fields, code: refusal.code });
    return refusal;
  }
}
