import { openHandoff } from '../sessions/handoff/fence.js';
import { projectReferenceMembership } from '../organizations/resource-membership.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import {
  hasModelCredentials,
  readModelRouting,
  residencyAllows,
  usesAgentApiKey,
} from '../model-gateway/model-routing-settings.js';
import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import {
  agentCredentialAad,
  type AgentCredentialErrorCode,
  AgentCredentialPayloadSchema,
  type AgentCredentialVariable,
  AgentDriverIdSchema,
  isTerminalSessionStatus,
  MODEL_GATEWAY_API_OF_DRIVER,
  type ModelGatewayApi,
  usesModelProvider,
  MODEL_GATEWAY_TOKEN_ENV,
  type ModelGatewayGrant,
  type SealedAgentCredential,
} from '@app/protocol';
import { JsonLogger, LOGGER } from '../common/logger.js';
import { secrets } from '../common/secrets.js';
import { DATABASE, type Db } from '../db/database.js';
import {
  ModelGatewayTokensService,
  type ModelGatewayTokenSubject,
} from '../model-gateway/model-gateway-tokens.service.js';
import { CommandsService } from '../sessions/commands.service.js';
import type { SandboxRow } from '../db/schema.js';
import {
  AGENT_CREDENTIAL_PROVIDER,
  type AgentCredentialProvider,
  AgentCredentialNotConfigured,
} from './agent-credential-provider.js';
import { sealAgentCredential } from './credential-seal.js';

/** The runner capability that applies a model gateway credential. */
export const MODEL_GATEWAY_CAPABILITY = 'model_gateway';

/** Reason given when the session uses the model gateway and its runner cannot. */
export const STALE_RUNNER_FOR_GATEWAY =
  "The session's agent account is an API key, so its agent must use the model gateway, and " +
  "the sandbox's runner cannot (it does not announce model_gateway): rebuild the agents image " +
  '(ORCH_SANDBOX_AGENTS_IMAGE) from the same version as the server';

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
    @Inject(ModelGatewayTokensService) private readonly gatewayTokens: ModelGatewayTokensService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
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
   * which never leaves its container's environment, opens it. When the
   * provider has an API key for the session (`apiKeyFor`), the credential is
   * a model gateway token instead (docs/protocol.md, "Model gateway"), and
   * only for a runner that announces `model_gateway`.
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
   *   credential the server does not have, with the provider's reason, or
   *   the session uses the gateway and its runner cannot),
   *   `no_sandbox_key` (a sandbox created without a key) or `internal` (an
   *   unknown driver, or variables the protocol refuses).
   */
  async forRunner(
    sandbox: Pick<SandboxRow, 'id' | 'agent_credential_key' | 'runner_capabilities'>,
    runner: { generation: number; peerAddress: string },
    sessionId: string,
    requestId: string,
  ): Promise<SealedAgentCredential | null> {
    const accessible = this.db
      .selectFrom('sessions')
      .where('sessions.id', '=', sessionId)
      .where('sessions.sandbox_id', '=', sandbox.id)
      .where((eb) =>
        projectReferenceMembership(eb.ref('sessions.owner_id'), eb.ref('sessions.project_id')),
      );
    const session = await accessible
      .leftJoin('projects', 'projects.id', 'sessions.project_id')
      .select([
        'sessions.driver',
        'sessions.owner_id',
        'sessions.status',
        'sessions.model_gateway_api',
        'projects.organization_id',
      ])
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
    const handoff = await openHandoff(this.db, sessionId);
    if (
      (handoff?.state === 'pending' && handoff.paused_at !== null) ||
      handoff?.rotation_generation === runner.generation
    )
      throw this.refuse(new AgentCredentialRefusal('session_closed'), fields);
    const driver = AgentDriverIdSchema.safeParse(session.driver);
    if (!driver.success) throw this.refuse(new AgentCredentialRefusal('internal'), fields);

    let variables: AgentCredentialVariable[];
    let modelGateway: ModelGatewayGrant | undefined;
    try {
      const subject = {
        sessionId,
        driver: driver.data,
        sandbox: { id: sandbox.id, generation: runner.generation },
      };
      const routing = await readModelRouting(this.db, session.organization_id);
      const byModel = usesModelProvider(driver.data);
      let api: ModelGatewayApi | null = byModel
        ? session.model_gateway_api
        : MODEL_GATEWAY_API_OF_DRIVER[driver.data];
      if (api !== null) {
        const selection = routing.select(api);
        if (!residencyAllows(selection)) {
          throw new AgentCredentialNotConfigured(
            driver.data,
            'The model upstream is outside the allowed processing regions',
          );
        }
        const { upstream } = selection;
        const available = usesAgentApiKey(this.config, api, upstream)
          ? (await this.provider.apiKeyFor({ ...subject, api }))?.vendor === api
          : upstream !== null && hasModelCredentials(this.config, upstream);
        if (upstream !== null && !available) {
          throw new AgentCredentialNotConfigured(
            driver.data,
            'The selected model provider has no API credential',
          );
        }
        if (!available) api = null;
      }
      if (api !== null) {
        // The key stays here; the agent gets a token for the gateway.
        if (!sandbox.runner_capabilities.includes(MODEL_GATEWAY_CAPABILITY)) {
          throw new AgentCredentialNotConfigured(driver.data, STALE_RUNNER_FOR_GATEWAY);
        }
        const token = await this.gatewayTokens.issue({
          sessionId,
          api,
          ownerId: session.owner_id,
          sandboxId: sandbox.id,
          generation: runner.generation,
          peerAddress: runner.peerAddress,
        });
        if (token === null) {
          throw this.refuse(new AgentCredentialRefusal('session_closed'), {
            ...fields,
            driver: driver.data,
          });
        }
        variables = [{ name: MODEL_GATEWAY_TOKEN_ENV[api], value: token }];
        modelGateway = { api };
      } else {
        if (byModel) {
          throw new AgentCredentialNotConfigured(
            driver.data,
            'The selected model provider has no API credential',
          );
        }
        if (
          driver.data !== 'fake' &&
          (this.config.modelGateway.only ||
            (driver.data === 'gemini-cli' && routing.select('openai').allowlists.length > 0))
        ) {
          throw new AgentCredentialNotConfigured(
            driver.data,
            'This agent needs a model gateway route under the current policy',
          );
        }
        variables = await this.provider.credentialFor(subject);
      }
    } catch (error) {
      if (!(error instanceof AgentCredentialNotConfigured)) throw error;
      throw this.refuse(new AgentCredentialRefusal('not_configured', error.message), {
        ...fields,
        driver: driver.data,
      });
    }
    if (driver.data === 'codex') {
      // Local authentication can survive on the workspace volume even if
      // account settings later switch to the gateway. Serialize the marker
      // with the ownership update so a stale request cannot enable local
      // authentication for the earlier owner after a transfer.
      const marked = await this.db
        .updateTable('sessions')
        .set({
          codex_gateway_only:
            modelGateway === undefined ? false : sql<boolean>`coalesce(codex_gateway_only, true)`,
        })
        .where('id', '=', sessionId)
        .where('sandbox_id', '=', sandbox.id)
        .where('owner_id', '=', session.owner_id)
        .executeTakeFirst();
      if (marked.numUpdatedRows === 0n) {
        throw this.refuse(new AgentCredentialRefusal('session_closed'), fields);
      }
    }
    // Before anything else can see them. A gateway token was registered,
    // for a bounded time, when it was issued.
    if (modelGateway === undefined) for (const { value } of variables) secrets.add(value);
    if (
      (await accessible
        .where('sessions.owner_id', '=', session.owner_id)
        .select('id')
        .executeTakeFirst()) === undefined
    )
      throw this.refuse(new AgentCredentialRefusal('not_found'), fields);
    const served = {
      ...fields,
      driver: driver.data,
      names: variables.map(({ name }) => name),
      ...(modelGateway === undefined ? {} : { modelGateway: modelGateway.api }),
    };
    if (variables.length === 0) {
      this.logger.info('agent credential served', served);
      return null;
    }
    const payload = AgentCredentialPayloadSchema.safeParse({
      variables,
      ...(modelGateway === undefined ? {} : { modelGateway }),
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
   * Issues a per-turn gateway credential to a TLS-authenticated Claude host.
   * Raw vendor credentials and subscription logins stay out of this path.
   *
   * @param subject - Server-verified lease, TLS peer, and session.
   * @returns A gateway token when the Anthropic route is available.
   */
  async forHostedClaude(
    subject: ModelGatewayTokenSubject & {
      api: 'anthropic';
      hostLease: NonNullable<ModelGatewayTokenSubject['hostLease']>;
    },
  ): Promise<string | null> {
    const session = await this.db
      .selectFrom('sessions')
      .leftJoin('projects', 'projects.id', 'sessions.project_id')
      .select('projects.organization_id')
      .where('sessions.id', '=', subject.sessionId)
      .where('sessions.sandbox_id', '=', subject.sandboxId)
      .where('sessions.agent_execution_mode', '=', 'agent_host')
      .where('sessions.driver', '=', 'claude-code')
      .where((eb) =>
        projectReferenceMembership(eb.ref('sessions.owner_id'), eb.ref('sessions.project_id')),
      )
      .executeTakeFirst();
    if (session === undefined) return null;
    const selection = (await readModelRouting(this.db, session.organization_id)).select(
      'anthropic',
    );
    if (!residencyAllows(selection)) return null;
    const available = usesAgentApiKey(this.config, 'anthropic', selection.upstream)
      ? (
          await this.provider.apiKeyFor({
            sessionId: subject.sessionId,
            driver: 'claude-code',
            api: 'anthropic',
          })
        )?.vendor === 'anthropic'
      : selection.upstream !== null && hasModelCredentials(this.config, selection.upstream);
    if (!available) return null;
    const token = await this.gatewayTokens.issue(subject);
    if (token !== null) {
      this.logger.info('Hosted agent gateway credential issued', {
        sessionId: subject.sessionId,
        turnId: subject.hostLease.turnId,
        driver: 'claude-code',
      });
    }
    return token;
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
