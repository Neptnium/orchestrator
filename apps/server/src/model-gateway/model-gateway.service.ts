import { once } from 'node:events';
import {
  type IncomingHttpHeaders,
  type IncomingMessage,
  type OutgoingHttpHeaders,
  type ClientRequest,
  type ServerResponse,
} from 'node:http';
import { HttpException, Inject, Injectable, type OnModuleDestroy } from '@nestjs/common';
import {
  findModelGatewayRoute,
  MAX_MODEL_GATEWAY_REQUEST_BYTES,
  MAX_MODEL_GATEWAY_REQUESTS_PER_SESSION,
  MAX_MODEL_GATEWAY_RESPONSE_BYTES,
  MODEL_GATEWAY_ANTHROPIC_ERROR_TYPES,
  MODEL_GATEWAY_HEADERS_TIMEOUT_MS,
  MODEL_GATEWAY_HTTP_STATUS,
  MODEL_GATEWAY_IDLE_TIMEOUT_MS,
  MODEL_GATEWAY_MAX_DURATION_MS,
  MODEL_GATEWAY_PATH,
  MODEL_GATEWAY_REQUEST_BODY_TIMEOUT_MS,
  type ModelGatewayAnthropicError,
  type ModelGatewayApi,
  type ModelGatewayErrorCode,
  type ModelGatewayOpenAiError,
  type ModelGatewayOutcome,
  type ModelGatewayRoute,
} from '@app/protocol';
import {
  AGENT_CREDENTIAL_PROVIDER,
  type AgentApiKey,
  type AgentCredentialProvider,
  AgentCredentialNotConfigured,
} from '../agent-credentials/agent-credential-provider.js';
import { addBudgetUsage, budgetRefusalNotice, checkBudget } from '../budgets/budget-accounting.js';
import { EVENT_BUS, type EventBus } from '../bus/event-bus.js';
import { secrets } from '../common/secrets.js';
import { JsonLogger, LOGGER } from '../common/logger.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DATABASE, type Db } from '../db/database.js';
import { JobsService } from '../jobs/jobs.service.js';
import { pruneModelRequests, recordModelRequest } from '../usage/usage-model-requests.js';
import { readUsageRetentionDays } from '../data-lifecycle/installation-data.js';
import {
  type ModelGatewayAccess,
  ModelGatewayTokensService,
} from './model-gateway-tokens.service.js';
import {
  type ModelRouteSelection,
  readModelRouting,
  residencyAllows,
  usesAgentApiKey,
} from './model-routing-settings.js';
import { ModelProviderRefusal, prepareModelRequest } from './model-provider-request.js';
import { type ModelProviderResponse, ModelProviderTransport } from './model-provider-transport.js';
import { type UsageReading, UsageObserver } from './usage-observer.js';

/** Messages of the gateway's refusals; none quotes a value. */
const MESSAGES: Readonly<Record<ModelGatewayErrorCode, string>> = {
  unauthorized: 'Missing, invalid or expired model gateway token',
  not_found: 'The model gateway does not relay this route',
  payload_too_large: 'The request body is too large',
  request_timeout: 'The request body did not arrive in time',
  too_many_requests: 'Too many model requests in flight for this session',
  budget_exhausted: 'A usage limit for this session has been reached',
  key_not_configured: 'The selected model provider has no API credential',
  residency_denied: 'The model upstream is outside the allowed processing regions',
  invalid_request: 'Expected a supported JSON model request',
  upstream_unavailable: 'The model API could not be reached',
  upstream_timeout: 'The model API did not answer in time',
  internal: 'The model gateway failed',
};

/** How often the requests in flight are checked again against Postgres. */
const RECHECK_INTERVAL_MS = 15_000;

/** Delay that groups the checks the bus signals ask for. */
const SIGNAL_RECHECK_DELAY_MS = 250;

/**
 * Request headers the gateway never relays: hop-by-hop headers, the
 * caller's credential (replaced by the API key), cookies, the forwarding
 * headers, and `accept-encoding` (the gateway asks for an identity body so
 * it can read the usage).
 */
const DROPPED_REQUEST_HEADERS = new Set([
  'host',
  'connection',
  'keep-alive',
  'proxy-connection',
  'proxy-authorization',
  'transfer-encoding',
  'te',
  'trailer',
  'upgrade',
  'expect',
  'authorization',
  'x-api-key',
  'api-key',
  'x-goog-api-key',
  'x-amz-security-token',
  'cookie',
  'accept-encoding',
  'origin',
  'referer',
  'forwarded',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-real-ip',
]);

/** Response headers the gateway never relays: hop-by-hop headers and cookies. */
const DROPPED_RESPONSE_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-connection',
  'proxy-authenticate',
  'transfer-encoding',
  'te',
  'trailer',
  'upgrade',
  'set-cookie',
]);

/** Why a request in flight was stopped. */
type StopReason =
  | 'client_closed'
  | 'revoked'
  | 'body_timeout'
  | 'body_too_large'
  | 'headers_timeout'
  | 'idle_timeout'
  | 'response_too_large'
  | 'max_duration'
  | 'shutdown';

/** A request the gateway is relaying. */
interface InFlight {
  readonly access: ModelGatewayAccess;
  /** Stops it: aborts the vendor request and ends the agent's response. */
  stop(reason: StopReason): void;
}

/**
 * Relays an agent CLI's model requests to its selected provider with
 * server-side authentication and streams responses as they arrive.
 *
 * @remarks
 * docs/protocol.md, "Model gateway". One request at a time per call of
 * {@link handle}:
 * 1. Only the routes of `MODEL_GATEWAY_ROUTES`; a request with an `Origin`
 *    (a browser) is refused.
 * 2. The token (`Authorization: Bearer`, or `x-api-key`) must hold
 *    (`ModelGatewayTokensService.authorize`), for the route's API, from the
 *    address it was issued to.
 * 3. At most `MAX_MODEL_GATEWAY_REQUESTS_PER_SESSION` in flight per session
 *    (on this server instance).
 * 4. Resolve the configured upstream and residency policy, then authenticate
 *    on the server. Direct requests that need no rewriting stream unchanged.
 *    Other requests adapt the bounded JSON to the selected provider.
 * 5. Accept at most `MAX_MODEL_GATEWAY_REQUEST_BYTES` within
 *    `MODEL_GATEWAY_REQUEST_BODY_TIMEOUT_MS`; stream the response back
 *    chunk by chunk with back-pressure (no buffering, so SSE events reach the
 *    CLI as they come), at most `MAX_MODEL_GATEWAY_RESPONSE_BYTES`, with
 *    headers, idle and total deadlines.
 * 6. The vendor request is aborted as soon as the agent's connection closes,
 *    and the request is stopped when its token stops holding (its session
 *    or sandbox ended, or a stop was asked): checked on the bus's
 *    `sandbox.ended`, `sandbox.commands` and `session.changed` signals and
 *    every 15 s.
 * 7. Each request is recorded in `usage_model_requests` with the tokens the
 *    vendor reported, and logged without a header, a body or a value.
 *
 * Nothing about a request outlives it: the counts in memory only track the
 * connections this instance holds.
 */
@Injectable()
export class ModelGatewayService implements OnModuleDestroy {
  private readonly logger: JsonLogger;
  private readonly inFlight = new Map<string, Set<InFlight>>();
  private readonly unsubscribe: (() => void)[] = [];
  private timer: NodeJS.Timeout | null = null;
  private readonly pendingChecks = new Set<string>();
  private pendingTimer: NodeJS.Timeout | null = null;

  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(ModelGatewayTokensService) private readonly tokens: ModelGatewayTokensService,
    @Inject(ModelProviderTransport) private readonly transport: ModelProviderTransport,
    @Inject(AGENT_CREDENTIAL_PROVIDER) private readonly credentials: AgentCredentialProvider,
    @Inject(EVENT_BUS) private readonly bus: EventBus,
    @Inject(JobsService) private readonly jobs: JobsService,
    @Inject(LOGGER) logger: JsonLogger,
  ) {
    this.logger = logger.child('model-gateway');
  }

  /**
   * Starts checking the requests in flight when sessions and sandboxes
   * change, and the hourly retention job.
   *
   * @throws Error when the job queue is not started.
   */
  async start(): Promise<void> {
    if (this.timer !== null) return;
    await this.jobs.work('model_gateway.retain', async () => {
      await this.retain();
    });
    this.unsubscribe.push(
      this.bus.subscribe('sandbox.ended', ({ sandboxId }) => {
        this.scheduleCheck(`sandbox:${sandboxId}`);
      }),
      // A stop queues a detach command for the session's sandbox.
      this.bus.subscribe('sandbox.commands', ({ sandboxId }) => {
        this.scheduleCheck(`sandbox:${sandboxId}`);
      }),
      this.bus.subscribe('session.changed', ({ sessionId }) => {
        if (this.inFlight.has(sessionId)) this.scheduleCheck(`session:${sessionId}`);
      }),
    );
    this.timer = setInterval(() => {
      void this.recheck(() => true);
    }, RECHECK_INTERVAL_MS);
    this.timer.unref();
  }

  /**
   * Deletes the tokens that no longer hold and the usage rows past
   * `ORCH_MODEL_USAGE_RETENTION_DAYS`.
   *
   * @throws Error when the database fails (the job is retried).
   */
  async retain(): Promise<void> {
    const tokens = await this.tokens.prune();
    const usage = await pruneModelRequests(
      this.db,
      await readUsageRetentionDays(this.db, this.config),
    );
    if (tokens > 0 || usage > 0) {
      this.logger.info('model gateway rows deleted', { tokens, usage });
    }
  }

  /** Stops the checks and every request in flight. */
  onModuleDestroy(): void {
    for (const unsubscribe of this.unsubscribe.splice(0)) unsubscribe();
    if (this.timer !== null) clearInterval(this.timer);
    if (this.pendingTimer !== null) clearTimeout(this.pendingTimer);
    this.timer = null;
    this.pendingTimer = null;
    for (const requests of this.inFlight.values()) {
      for (const request of requests) request.stop('shutdown');
    }
  }

  /**
   * Tells whether a request is for the gateway.
   *
   * @param url - The request's URL (path and query).
   * @returns True for a path under `MODEL_GATEWAY_PATH`.
   */
  static handles(url: string | undefined): boolean {
    return url?.startsWith(`${MODEL_GATEWAY_PATH}/`) === true;
  }

  /**
   * Relays one request; never throws.
   *
   * @param req - The agent's request, its body not read yet.
   * @param res - Its response.
   * @returns Resolves once the response ended and the request was recorded.
   */
  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const startedAt = new Date();
    // Errors reach the code below through the streams' iterators and `close`;
    // a stray `error` event must not become an uncaught exception.
    req.on('error', ignore);
    res.on('error', ignore);
    const url = new URL(req.url ?? '/', 'http://gateway');
    const shape: ModelGatewayApi = url.pathname.startsWith(`${MODEL_GATEWAY_PATH}/openai/`)
      ? 'openai'
      : 'anthropic';
    res.setHeader('Cache-Control', 'no-store');
    const route = findModelGatewayRoute(req.method ?? '', url.pathname);
    if (route === null) {
      refuse(req, res, shape, 'not_found');
      return;
    }
    // A browser page (the sandbox's own Chromium included) has no business here.
    if (req.headers.origin !== undefined) {
      refuse(req, res, shape, 'unauthorized');
      return;
    }

    let access: ModelGatewayAccess | null;
    try {
      access = await this.tokens.authorize(
        callerToken(req.headers),
        route.api,
        req.socket.remoteAddress,
      );
    } catch (error) {
      this.logger.error('model gateway token check failed', { error: errorText(error) });
      refuse(req, res, shape, 'internal');
      return;
    }
    if (access === null) {
      refuse(req, res, shape, 'unauthorized');
      return;
    }

    const declared = Number(req.headers['content-length'] ?? 0);
    if (Number.isFinite(declared) && declared > MAX_MODEL_GATEWAY_REQUEST_BYTES) {
      refuse(req, res, shape, 'payload_too_large');
      return;
    }
    let selection: ModelRouteSelection;
    let apiKey: AgentApiKey | null;
    try {
      selection = (await readModelRouting(this.db, access.organizationId)).select(route.api);
      if (!residencyAllows(selection)) {
        refuse(req, res, route.api, 'residency_denied');
        return;
      }
      apiKey = await this.providerKey(selection, access);
    } catch (error) {
      if (error instanceof AgentCredentialNotConfigured) {
        refuse(req, res, shape, 'key_not_configured');
        return;
      }
      this.logger.error('model gateway upstream lookup failed');
      refuse(req, res, shape, 'internal');
      return;
    }
    const bedrock = selection.upstream?.provider === 'bedrock';
    if (
      bedrock ? this.config.modelGateway.credentials.aws === null : apiKey?.vendor !== route.api
    ) {
      refuse(req, res, shape, 'key_not_configured');
      return;
    }

    try {
      // Check the account this request bills (the resolved credential's, null
      // for the server's), as recordModelRequest records it. Sessions without
      // a project organization are still checked: the organization key they
      // bill may have limits.
      const subject = { ...access, accountId: apiKey?.accountId ?? null };
      await this.db.transaction().execute((tx) => checkBudget(tx, subject));
    } catch (error) {
      if (error instanceof HttpException && error.getStatus() === 429) {
        // The limit, its window and reset, without the billed account's name.
        refuse(req, res, shape, 'budget_exhausted', budgetRefusalNotice(error.getResponse()));
      } else {
        this.logger.error('model gateway budget check failed');
        refuse(req, res, shape, 'internal');
      }
      return;
    }
    await this.relay(req, res, route, url.search, access, selection, apiKey, startedAt);
  }

  private async providerKey(
    selection: ModelRouteSelection,
    access: ModelGatewayAccess,
  ): Promise<AgentApiKey | null> {
    const { upstream } = selection;
    if (usesAgentApiKey(this.config, access.api, upstream)) {
      return this.credentials.apiKeyFor({
        sessionId: access.sessionId,
        driver: access.driver,
        api: access.api,
      });
    }
    if (upstream === null || upstream.provider === 'bedrock') return null;
    const value = this.config.modelGateway.credentials.key(
      upstream.provider,
      upstream.credentialAlias,
    );
    secrets.add(value);
    return value === null ? null : { vendor: access.api, value, accountId: null };
  }

  /**
   * Streams the request to the vendor and its response back, then records it.
   *
   * @param req - The agent's request.
   * @param res - Its response.
   * @param route - The route.
   * @param search - The query string, relayed to direct providers.
   * @param access - What the token allows.
   * @param selection - Effective upstream and regional policy.
   * @param apiKey - The direct API key or cloud credential, if this provider needs one.
   * @param startedAt - When the request arrived.
   */
  private async relay(
    req: IncomingMessage,
    res: ServerResponse,
    route: ModelGatewayRoute,
    search: string,
    access: ModelGatewayAccess,
    selection: ModelRouteSelection,
    apiKey: AgentApiKey | null,
    startedAt: Date,
  ): Promise<void> {
    // Checked and taken with no `await` in between, so the limit is exact.
    let sessionRequests = this.inFlight.get(access.sessionId);
    if ((sessionRequests?.size ?? 0) >= MAX_MODEL_GATEWAY_REQUESTS_PER_SESSION) {
      res.setHeader('retry-after', '1');
      refuse(req, res, route.api, 'too_many_requests');
      return;
    }
    const controller = new AbortController();
    // Resolves when the request is stopped; awaited beside every wait, so none outlives a stop.
    const stopped = new Promise<void>((resolve) => {
      controller.signal.addEventListener(
        'abort',
        () => {
          resolve();
        },
        { once: true },
      );
    });
    // Changed by `stop` and callbacks: read through `isStopped`, never narrowed.
    const state: { reason: StopReason | null } = { reason: null };
    const isStopped = (): boolean => state.reason !== null;
    let status: number | null = null;
    let observer: UsageObserver | null = null;
    let outcome: ModelGatewayOutcome = 'failed';
    const timers = new Set<NodeJS.Timeout>();
    const stop = (why: StopReason): void => {
      if (state.reason !== null) return;
      state.reason = why;
      controller.abort();
      // Once the answer started, ending it early is the only way to tell the agent.
      if (res.headersSent && !res.writableEnded) res.destroy();
    };
    const timer = (ms: number, why: StopReason): NodeJS.Timeout => {
      const handle = setTimeout(() => {
        stop(why);
      }, ms);
      timers.add(handle);
      return handle;
    };
    const entry: InFlight = { access, stop };
    if (sessionRequests === undefined) {
      sessionRequests = new Set();
      this.inFlight.set(access.sessionId, sessionRequests);
    }
    sessionRequests.add(entry);
    const onClose = (): void => {
      if (!res.writableFinished) stop('client_closed');
    };
    res.on('close', onClose);
    // The agent may have gone while its token and key were checked.
    if (res.destroyed || req.socket.destroyed) stop('client_closed');
    timer(MODEL_GATEWAY_MAX_DURATION_MS, 'max_duration');

    let answer: ModelProviderResponse | undefined;
    try {
      const bodyTimer = timer(MODEL_GATEWAY_REQUEST_BODY_TIMEOUT_MS, 'body_timeout');
      const headersTimer = timer(MODEL_GATEWAY_HEADERS_TIMEOUT_MS, 'headers_timeout');
      const bodyDone = (): void => {
        clearTimeout(bodyTimer);
      };
      const chunks = requestChunks(req, stopped, isStopped, () => {
        stop('body_too_large');
      });
      const { upstream } = selection;
      if (
        upstream === null ||
        ('baseUrl' in upstream && Object.keys(upstream.modelMap).length === 0)
      ) {
        const target = new URL(
          `${upstream?.baseUrl ?? this.config.modelGateway.upstreams[route.api]}${route.path}${search}`,
        );
        const outgoing = this.transport.http(target, {
          method: route.method,
          headers: upstreamHeaders(req.headers, route.api, apiKey?.value ?? ''),
          signal: controller.signal,
        });
        answer = await openHttp(outgoing, sendBody(chunks, outgoing, stopped).then(bodyDone));
      } else {
        const parts: Buffer[] = [];
        for await (const chunk of chunks) parts.push(chunk);
        bodyDone();
        const opened = this.openConfigured(
          req,
          route,
          search,
          selection,
          apiKey?.value,
          Buffer.concat(parts),
          controller.signal,
        );
        // Aborting a request must also release the relay while credentials are exchanged.
        answer = await Promise.race([
          opened,
          stopped.then(() => {
            throw new Error('Request stopped');
          }),
        ]);
      }
      clearTimeout(headersTimer);
      if (isStopped()) throw new Error('Request stopped');
      if (selection.allowlists.length > 0 && answer.status >= 300 && answer.status < 400) {
        throw new ModelProviderRefusal('residency_denied');
      }

      status = answer.status;
      res.writeHead(status, responseHeaders(answer.headers));
      res.flushHeaders();
      observer = new UsageObserver(route.api, route.operation, answer.headers['content-type']);
      let bytes = 0;
      let idle = timer(MODEL_GATEWAY_IDLE_TIMEOUT_MS, 'idle_timeout');
      for await (const chunk of answer.body) {
        clearTimeout(idle);
        timers.delete(idle);
        bytes += chunk.length;
        if (bytes > MAX_MODEL_GATEWAY_RESPONSE_BYTES) {
          stop('response_too_large');
          break;
        }
        if (res.destroyed) stop('client_closed');
        if (isStopped()) break;
        observer.push(chunk);
        if (!res.write(chunk)) await Promise.race([once(res, 'drain'), stopped]);
        if (isStopped()) break;
        idle = timer(MODEL_GATEWAY_IDLE_TIMEOUT_MS, 'idle_timeout');
      }
      if (!isStopped()) outcome = 'completed';
    } catch (error) {
      const reason = state.reason;
      if (reason === null && !(error instanceof ModelProviderRefusal)) {
        // SDK errors can include the request, its authentication, or an upstream response.
        this.logger.warn('model gateway request failed', {
          sessionId: access.sessionId,
          api: route.api,
        });
      }
      if (!res.headersSent && !res.writableEnded && reason !== 'client_closed') {
        const code: ModelGatewayErrorCode =
          error instanceof ModelProviderRefusal
            ? error.code
            : reason === 'headers_timeout'
              ? 'upstream_timeout'
              : reason === 'body_too_large'
                ? 'payload_too_large'
                : reason === 'body_timeout'
                  ? 'request_timeout'
                  : reason === 'revoked'
                    ? 'unauthorized'
                    : 'upstream_unavailable';
        refuse(req, res, route.api, code);
      } else if (!res.writableEnded) {
        res.destroy();
      }
    } finally {
      for (const handle of timers) clearTimeout(handle);
      answer?.dispose?.();
      controller.abort();
      res.off('close', onClose);
      sessionRequests.delete(entry);
      if (sessionRequests.size === 0 && this.inFlight.get(access.sessionId) === sessionRequests) {
        this.inFlight.delete(access.sessionId);
      }
      const reason = state.reason;
      if (reason === 'client_closed' || reason === 'revoked' || reason === 'shutdown') {
        outcome = 'cancelled';
      }
      const usage = observer?.finish() ?? null;
      await this.record(
        access,
        apiKey?.accountId ?? null,
        route,
        status,
        outcome,
        usage,
        startedAt,
        reason,
      );
      if (outcome === 'completed') res.end();
    }
  }

  private async openConfigured(
    req: IncomingMessage,
    route: ModelGatewayRoute,
    search: string,
    selection: ModelRouteSelection,
    credential: string | undefined,
    body: Buffer,
    signal: AbortSignal,
  ): Promise<ModelProviderResponse> {
    const { upstream, allowlists } = selection;
    if (upstream === null) throw new Error('Expected a configured upstream');
    const prepared = prepareModelRequest(
      upstream,
      route,
      search,
      body,
      req.headers,
      allowlists.length > 0,
    );
    signal.throwIfAborted();
    if (prepared.kind === 'bedrock' && upstream.provider === 'bedrock') {
      const credentials = this.config.modelGateway.credentials.aws;
      if (credentials === null) throw new Error('Missing AWS credentials');
      return this.transport.bedrock(
        {
          ...prepared,
          region: upstream.region,
          roleArn: upstream.roleArn,
          credentials,
        },
        signal,
      );
    }
    if (prepared.kind !== 'http' || credential === undefined)
      throw new Error('Missing HTTP credential');
    const headers =
      upstream.provider === 'anthropic' || upstream.provider === 'openai'
        ? upstreamHeaders(req.headers, route.api, credential)
        : { 'accept-encoding': 'identity', ...prepared.headers };
    if (upstream.provider === 'azure') headers['api-key'] = credential;
    if (upstream.provider === 'vertex') {
      headers.authorization = `Bearer ${await this.transport.vertexToken(credential)}`;
    }
    signal.throwIfAborted();
    headers['content-type'] = 'application/json';
    headers['content-length'] = prepared.body.length;
    delete headers['content-encoding'];
    const outgoing = this.transport.http(prepared.url, { method: route.method, headers, signal });
    return openHttp(
      outgoing,
      Promise.resolve().then(() => {
        outgoing.end(prepared.body);
      }),
    );
  }

  /**
   * Records and logs a relayed request; never throws.
   *
   * @param access - What the token allowed.
   * @param accountId - The agent account of the key; null for the server's environment.
   * @param route - The route.
   * @param status - The vendor's status, or null when it never answered.
   * @param outcome - How the request ended.
   * @param usage - What was read of the response, or null.
   * @param startedAt - When the request arrived.
   * @param reason - Why it was stopped, if it was.
   */
  private async record(
    access: ModelGatewayAccess,
    accountId: string | null,
    route: ModelGatewayRoute,
    status: number | null,
    outcome: ModelGatewayOutcome,
    usage: UsageReading | null,
    startedAt: Date,
    reason: StopReason | null,
  ): Promise<void> {
    const finishedAt = new Date();
    const tokens = {
      inputTokens: usage?.inputTokens ?? null,
      outputTokens: usage?.outputTokens ?? null,
      cacheReadInputTokens: usage?.cacheReadInputTokens ?? null,
      cacheCreationInputTokens: usage?.cacheCreationInputTokens ?? null,
    };
    this.logger.info('model request relayed', {
      sessionId: access.sessionId,
      api: route.api,
      operation: route.operation,
      status,
      outcome,
      ...(reason === null ? {} : { reason }),
      model: usage?.model ?? null,
      ...tokens,
      durationMs: finishedAt.getTime() - startedAt.getTime(),
    });
    try {
      // The request was activity: the idle window starts again from its end.
      await this.tokens.renew([access.tokenHash]);
    } catch (error) {
      this.logger.warn('model gateway token not renewed', {
        sessionId: access.sessionId,
        error: errorText(error),
      });
    }
    try {
      await this.db.transaction().execute(async (tx) => {
        await recordModelRequest(tx, {
          userId: access.userId,
          sessionId: access.sessionId,
          accountId,
          api: route.api,
          operation: route.operation,
          model: usage?.model ?? null,
          status,
          outcome,
          ...tokens,
          startedAt,
          finishedAt,
        });
        const inputTokens =
          BigInt(tokens.inputTokens ?? 0) +
          (route.api === 'anthropic'
            ? BigInt(tokens.cacheReadInputTokens ?? 0) +
              BigInt(tokens.cacheCreationInputTokens ?? 0)
            : 0n);
        // The account the request billed: a standalone chat's usage counts in
        // its organization when that is one of the organization's keys.
        await addBudgetUsage(
          tx,
          { ...access, accountId },
          {
            inputTokens: String(inputTokens),
            outputTokens: String(tokens.outputTokens ?? 0),
            turns: 0,
            requests: 1,
          },
        );
      });
    } catch (error) {
      this.logger.error('model request usage not recorded', {
        sessionId: access.sessionId,
        error: errorText(error),
      });
    }
  }

  /**
   * Groups the checks the bus signals ask for.
   *
   * @param key - `sandbox:<id>` or `session:<id>`.
   */
  private scheduleCheck(key: string): void {
    this.pendingChecks.add(key);
    if (this.pendingTimer !== null) return;
    this.pendingTimer = setTimeout(() => {
      this.pendingTimer = null;
      const keys = new Set(this.pendingChecks);
      this.pendingChecks.clear();
      void this.recheck(
        ({ access }) =>
          keys.has(`sandbox:${access.sandboxId}`) || keys.has(`session:${access.sessionId}`),
      );
    }, SIGNAL_RECHECK_DELAY_MS);
    this.pendingTimer.unref();
  }

  /**
   * Stops the requests in flight whose token no longer holds.
   *
   * @param filter - Which requests to check.
   */
  private async recheck(filter: (request: InFlight) => boolean): Promise<void> {
    const requests = [...this.inFlight.values()].flatMap((set) => [...set]).filter(filter);
    if (requests.length === 0) return;
    let valid: Set<string>;
    try {
      valid = await this.tokens.stillValid([
        ...new Set(requests.map(({ access }) => access.tokenHash)),
      ]);
    } catch (error) {
      this.logger.warn('model gateway check failed', { error: errorText(error) });
      return;
    }
    for (const request of requests) {
      if (!valid.has(request.access.tokenHash)) request.stop('revoked');
    }
  }
}

/**
 * Reads the caller's token: `Authorization: Bearer` (Claude Code's
 * `ANTHROPIC_AUTH_TOKEN`, Codex's `env_key`), else `x-api-key`.
 *
 * @param headers - The request's headers.
 * @returns The token, or an empty string.
 */
function callerToken(headers: IncomingHttpHeaders): string {
  const authorization = headers.authorization;
  if (authorization?.startsWith('Bearer ') === true) {
    return authorization.slice('Bearer '.length).trim();
  }
  const key = headers['x-api-key'];
  return typeof key === 'string' ? key.trim() : '';
}

/**
 * Builds the headers of the vendor request.
 *
 * @remarks
 * Vendors add request headers with their releases (`anthropic-beta` values,
 * new `anthropic-*` headers), so the headers are relayed as an open list
 * minus {@link DROPPED_REQUEST_HEADERS} and those `Connection` names; then
 * the API key goes in the vendor's own header.
 *
 * @param incoming - The agent's request headers.
 * @param api - The vendor API.
 * @param apiKey - The owner's API key.
 * @returns The headers to send.
 */
function upstreamHeaders(
  incoming: IncomingHttpHeaders,
  api: ModelGatewayApi,
  apiKey: string,
): OutgoingHttpHeaders {
  const hopByHop = connectionNames(incoming.connection);
  const headers: OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(incoming)) {
    if (value === undefined || DROPPED_REQUEST_HEADERS.has(name) || hopByHop.has(name)) continue;
    headers[name] = value;
  }
  headers['accept-encoding'] = 'identity';
  if (api === 'anthropic') headers['x-api-key'] = apiKey;
  else headers.authorization = `Bearer ${apiKey}`;
  return headers;
}

/**
 * Builds the headers of the agent's response from the vendor's.
 *
 * @param incoming - The vendor's response headers.
 * @returns Every header but {@link DROPPED_RESPONSE_HEADERS} and those `Connection` names.
 */
function responseHeaders(incoming: IncomingHttpHeaders): OutgoingHttpHeaders {
  const hopByHop = connectionNames(incoming.connection);
  const headers: OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(incoming)) {
    if (value === undefined || DROPPED_RESPONSE_HEADERS.has(name) || hopByHop.has(name)) continue;
    headers[name] = value;
  }
  headers['cache-control'] = 'no-store';
  return headers;
}

/**
 * Reads the header names a `Connection` header lists.
 *
 * @param value - The header.
 * @returns The names, lower case.
 */
function connectionNames(value: string | undefined): Set<string> {
  return new Set(
    (value ?? '')
      .split(',')
      .map((name) => name.trim().toLowerCase())
      .filter((name) => name !== ''),
  );
}

/** What {@link sendBody} races its waits against. */
const STOPPED = Symbol('stopped');

/**
 * Reads the agent body within the relay's size and cancellation limits.
 * @param req - Incoming model request.
 * @param stopped - Resolves when the relay is stopped.
 * @param isStopped - Whether a stop has been requested.
 * @param tooLarge - Stops the relay when its byte limit is exceeded.
 */
async function* requestChunks(
  req: IncomingMessage,
  stopped: Promise<void>,
  isStopped: () => boolean,
  tooLarge: () => void,
): AsyncGenerator<Buffer> {
  const halted = stopped.then((): typeof STOPPED => STOPPED);
  const chunks = (req as AsyncIterable<Buffer>)[Symbol.asyncIterator]();
  let bytes = 0;
  while (!isStopped()) {
    const next = await Promise.race([chunks.next(), halted]);
    if (next === STOPPED || isStopped()) break;
    if (next.done === true) return;
    bytes += next.value.length;
    if (bytes > MAX_MODEL_GATEWAY_REQUEST_BYTES) {
      tooLarge();
      throw new Error('Request body too large');
    }
    yield next.value;
  }
  throw new Error('Request stopped');
}

/**
 * Writes a request with back-pressure, even when the vendor initially stops reading.
 * @param chunks - Bounded agent request body.
 * @param upstream - Request to the vendor.
 * @param stopped - Resolves when the relay is stopped.
 */
async function sendBody(
  chunks: AsyncIterable<Buffer>,
  upstream: ClientRequest,
  stopped: Promise<void>,
): Promise<void> {
  for await (const chunk of chunks) {
    if (!upstream.write(chunk)) await Promise.race([once(upstream, 'drain'), stopped]);
  }
  upstream.end();
}

/**
 * Waits for either the vendor's reply or a request write failure.
 * @param outgoing - Request to the vendor.
 * @param sending - Pending write of the request body.
 */
async function openHttp(
  outgoing: ClientRequest,
  sending: Promise<void>,
): Promise<ModelProviderResponse> {
  outgoing.on('error', ignore);
  const responded = new Promise<IncomingMessage>((resolve, reject) => {
    outgoing.once('response', resolve);
    outgoing.once('error', reject);
  });
  // An upstream may answer before the agent finishes sending its body.
  const answer = await Promise.race([responded, sending.then(() => responded)]);
  return {
    status: answer.statusCode ?? 502,
    headers: answer.headers,
    body: answer as AsyncIterable<Buffer>,
  };
}

/**
 * Answers a refusal in the shape of the route's API, so the CLI shows it as
 * it would the vendor's own error.
 *
 * @param req - The request; its body is discarded.
 * @param res - The response.
 * @param api - Which error shape to use.
 * @param code - The refusal.
 * @param detail - Message in place of the code's, when it says more (a limit's reset).
 */
function refuse(
  req: IncomingMessage,
  res: ServerResponse,
  api: ModelGatewayApi,
  code: ModelGatewayErrorCode,
  detail: string | null = null,
): void {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  const message = detail ?? MESSAGES[code];
  const status = MODEL_GATEWAY_HTTP_STATUS[code];
  const body: ModelGatewayAnthropicError | ModelGatewayOpenAiError =
    api === 'anthropic'
      ? { type: 'error', error: { type: MODEL_GATEWAY_ANTHROPIC_ERROR_TYPES[code], message }, code }
      : {
          error: {
            message,
            type: status >= 500 ? 'server_error' : 'invalid_request_error',
            code,
            param: null,
          },
        };
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
    // An unread body would otherwise keep the connection busy.
    connection: 'close',
  });
  res.end(text);
  req.resume();
}

/** Listener that swallows an `error` event handled elsewhere. */
function ignore(): void {
  // Handled by the code that reads or writes the stream.
}

/**
 * Describes an error for a log line: its message, never a value it holds.
 *
 * @param error - What was thrown.
 * @returns The message.
 */
function errorText(error: unknown): string {
  return error instanceof Error ? error.message : 'unknown error';
}
