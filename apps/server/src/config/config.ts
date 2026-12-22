import { canonicalHostname } from '../common/http-host.js';
import {
  modelProviderCredentials,
  type ModelProviderCredentials,
} from '../model-gateway/model-provider-credentials.js';
import { readFileSync } from 'node:fs';
import { BlockList, isIP } from 'node:net';
import { fileURLToPath } from 'node:url';
import {
  EgressModeSchema,
  type EgressMode,
  type EgressRule,
  MAX_ARTIFACT_BYTES,
  type ModelGatewayApi,
  SandboxProfileSchema,
  SandboxOrphanStopMinutesSchema,
  type SandboxProfile,
  SandboxRegistrySchema,
  SandboxComputeLimitsSchema,
  type SandboxComputeLimits,
  MAX_SANDBOX_SESSIONS,
} from '@app/protocol';
import { z } from 'zod';
import {
  DEFAULT_RELAY_BYTES_PER_SECOND,
  DEFAULT_RELAY_FRAMES_PER_SECOND,
  type FrameRateLimits,
  LARGEST_BROWSER_FRAME_BYTES,
} from '../browser/frame-rate-limiter.js';
import { parseEgressAllowlist } from '../egress/egress-allowlist.js';
import {
  readExternalSecretsConfig,
  type ExternalSecretsConfig,
} from '../environment/external-secrets-config.js';
import { type EnvironmentKeys, readEnvironmentKeys } from '../environment/environment-cipher.js';
import { normalizePrivateKeyPem, parseAppPrivateKey } from '../github/github-app-key.js';
import { loadPushConfig, type PushConfig } from '../notifications/push-config.js';
import {
  type MetricsConfig,
  readMetricsConfig,
  readTracingConfig,
  type TracingConfig,
} from '../observability/observability-config.js';
import type { InboundLimits } from '../runner-gateway/inbound-budget.js';
import type { KubernetesSandboxConfig } from '../sandbox/kubernetes-sandbox-provider.js';
import { MIN_SANDBOX_MEMORY_MIB } from '../sandbox/sandbox-resources.js';

/** Injection token of the validated {@link AppConfig}. */
export const APP_CONFIG = Symbol('APP_CONFIG');

/** Placeholder password shipped in `.env.example`; the server warns while it is in use. */
export const PLACEHOLDER_ADMIN_PASSWORD = 'change-me-now';

const bool = z
  .enum(['true', 'false', '1', '0'])
  .transform((value) => value === 'true' || value === '1');

/**
 * An optional variable where an empty value means "not set": compose passes
 * `NAME=` for a variable it interpolates from nothing.
 *
 * @param schema - Schema of a set value.
 * @returns The schema, accepting an empty string as absent.
 */
function optional<T extends z.ZodType>(schema: T) {
  return z.preprocess((value) => (value === '' ? undefined : value), schema.optional());
}

/** Default REST API of github.com; GitHub Enterprise Server uses `https://HOST/api/v3`. */
export const DEFAULT_GITHUB_API_URL = 'https://api.github.com';

/** Host of the repositories of github.com, whose API lives on another host. */
const GITHUB_COM_HOST = 'github.com';

/** A GitHub App id (digits) or client id. */
const GITHUB_APP_ID_PATTERN = /^[A-Za-z0-9._-]+$/;

/**
 * Shortest webhook secret accepted. A shorter one is easy to guess, and
 * below 8 characters the redactor would not even hide it.
 */
const GITHUB_WEBHOOK_SECRET_MIN_LENGTH = 16;

const trustedProxies = z
  .string()
  .trim()
  .default('')
  .transform((value, ctx) => {
    const proxies = new BlockList();
    if (value === '') return proxies;
    for (const entry of value.split(',')) {
      const match = /^([^/]+)(?:\/([0-9]{1,3}))?$/.exec(entry.trim());
      const address = match?.[1] ?? '';
      const prefix = match?.[2];
      const family = isIP(address);
      if (
        family === 0 ||
        address.includes('%') ||
        (prefix !== undefined && Number(prefix) > (family === 4 ? 32 : 128))
      ) {
        ctx.addIssue({ code: 'custom', message: 'Expected a list of IP addresses or CIDR ranges' });
        return z.NEVER;
      }
      const type = family === 4 ? 'ipv4' : 'ipv6';
      if (prefix === undefined) proxies.addAddress(address, type);
      else proxies.addSubnet(address, Number(prefix), type);
    }
    return proxies;
  });

const kubernetesNamespace = z
  .string()
  .max(63)
  .regex(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/);

const kubernetesCidrs = z
  .string()
  .default('')
  .transform((value) =>
    value
      .split(',')
      .map((cidr) => cidr.trim())
      .filter(Boolean),
  )
  .refine(
    (cidrs) =>
      cidrs.every((cidr) => {
        const [, address = '', prefix] = /^([^/]+)\/([0-9]{1,3})$/.exec(cidr) ?? [];
        const family = isIP(address);
        return (
          !address.includes('%') && family !== 0 && Number(prefix) <= (family === 4 ? 32 : 128)
        );
      }),
    'Expected a comma-separated list of IP CIDR ranges',
  );

const ConfigSchema = z.object({
  ORCH_DATABASE_URL: z.string().min(1),
  ORCH_LISTEN_HOST: z.string().default('0.0.0.0'),
  ORCH_LISTEN_PORT: z.coerce.number().int().min(0).max(65535).default(3000),
  ORCH_PREVIEW_PORT: optional(z.coerce.number().int().min(0).max(65535)),
  ORCH_PREVIEW_PUBLIC_PORT: optional(z.coerce.number().int().min(1).max(65535)),
  ORCH_PREVIEW_HOST: optional(
    z
      .string()
      .trim()
      .toLowerCase()
      .regex(
        /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/,
        'Expected the DNS suffix of the preview wildcard',
      )
      .max(200),
  ),
  ORCH_LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  // Checked by readMetricsConfig and readTracingConfig, whose errors never quote a token.
  ORCH_METRICS_HOST: optional(z.string().trim()),
  ORCH_METRICS_PORT: optional(z.coerce.number().int().min(0).max(65535)),
  ORCH_METRICS_TOKEN: optional(z.string()),
  ORCH_TRACING_OTLP_ENDPOINT: optional(z.string().trim()),
  ORCH_TRACING_OTLP_HEADERS: optional(z.string()),
  ORCH_TRACING_SAMPLE_RATIO: optional(z.coerce.number().min(0).max(1)),
  ORCH_TRACING_SERVICE_NAME: optional(z.string().trim()),
  ORCH_ADMIN_EMAIL: optional(z.email()),
  ORCH_ADMIN_PASSWORD: optional(z.string().min(8)),
  ORCH_COOKIE_SECURE: bool.default(false),
  ORCH_TRUSTED_PROXIES: trustedProxies,
  ORCH_PUBLIC_ORIGIN: z
    .string()
    .regex(/^https?:\/\/[^/\\?#@,\s]+\/?$/i, 'Expected an HTTP(S) origin')
    .pipe(z.url())
    .transform((value) => new URL(value).origin)
    .or(z.literal('').transform(() => null))
    .default(null),
  ORCH_ALLOWED_HOSTS: z
    .string()
    .default('')
    .transform((value, ctx) => {
      if (value.trim() === '') return [];
      return value.split(',').map((entry) => {
        const hostname = canonicalHostname(entry.trim());
        if (hostname !== null) return hostname;
        ctx.addIssue({
          code: 'custom',
          message: 'Expected a comma-separated list of bare hostnames or IP literals',
        });
        return z.NEVER;
      });
    }),
  ORCH_MAX_USER_STREAMS: z.coerce.number().int().min(1).max(10_000).default(100),
  ORCH_MAX_TOKEN_STREAMS: z.coerce.number().int().min(1).max(10_000).default(32),
  ORCH_SESSION_TTL_HOURS: z.coerce
    .number()
    .int()
    .min(1)
    .default(24 * 30),
  ORCH_INSTANCE_ID: z
    .string()
    .regex(/^[a-z0-9][a-z0-9_.-]*$/)
    .default('default'),
  ORCH_SANDBOX_PROVIDER: z.enum(['docker', 'kubernetes']).default('docker'),
  ORCH_SANDBOX_SUSPEND_ON_SHUTDOWN: optional(z.enum(['all', 'none'])),
  ORCH_SANDBOX_ORPHAN_STOP_MINUTES: optional(SandboxOrphanStopMinutesSchema),
  ORCH_SANDBOX_PROFILE: SandboxProfileSchema.default('standard'),
  ORCH_KUBERNETES_NAMESPACE: kubernetesNamespace.default('default'),
  ORCH_KUBERNETES_KUBECONFIG: optional(z.string().trim().min(1)),
  ORCH_KUBERNETES_SERVER_NAMESPACE: optional(kubernetesNamespace),
  ORCH_KUBERNETES_SERVER_PORT: optional(z.coerce.number().int().min(1).max(65535)),
  ORCH_KUBERNETES_VOLUME_QUOTA_ENFORCED: bool.default(false),
  ORCH_KUBERNETES_USER_NAMESPACES: bool.default(false),
  ORCH_KUBERNETES_POD_PIDS_LIMIT: optional(z.coerce.number().int().positive()),
  ORCH_KUBERNETES_VOLUME_MIB: z.coerce.number().int().min(1).default(10240),
  ORCH_KUBERNETES_STORAGE_CLASS: optional(z.string().trim().min(1)),
  ORCH_KUBERNETES_EGRESS_CIDRS: kubernetesCidrs,
  ORCH_DOCKER_HOST: z.string().default('tcp://socket-proxy:2375'),
  ORCH_SANDBOX_NETWORK: z.string().default('orch-sandboxes'),
  // Inspected through the socket proxy, whose rule allows these names only.
  ORCH_SANDBOX_RESTRICTED_NETWORK: z
    .string()
    .regex(/^[0-9A-Za-z][0-9A-Za-z_.-]*$/)
    .default('orch-sandboxes-restricted'),
  ORCH_EGRESS_MODE: optional(EgressModeSchema),
  // Checked by parseEgressAllowlist, whose error names the invalid entries.
  ORCH_EGRESS_ALLOWLIST: optional(z.string()),
  ORCH_EGRESS_TOKEN_FILE: optional(z.string().regex(/^\//, 'Expected an absolute path')),
  ORCH_EGRESS_PROXY_URL: z
    .string()
    .default('http://egress-proxy:3128')
    .refine((value) => {
      const url = URL.parse(value);
      return (
        url !== null &&
        url.protocol === 'http:' &&
        url.username === '' &&
        url.password === '' &&
        url.pathname === '/' &&
        url.search === '' &&
        url.hash === ''
      );
    }, 'Expected http://host:port, without credentials or path'),
  ORCH_SANDBOX_IMAGE: z.string().default('orch-sandbox:local'),
  ORCH_SANDBOX_AGENTS_IMAGE: z.string().default('orch-sandbox-agents:local'),
  ORCH_SANDBOX_ALLOWED_REGISTRIES: z
    .string()
    .default('')
    .transform((value) =>
      value
        .split(',')
        .map((part) => part.trim())
        .filter(Boolean),
    )
    .pipe(z.array(SandboxRegistrySchema)),
  ORCH_SANDBOX_DOCKERFILE_BUILDS: bool.default(false),
  // Retired: ignored with a warning (the server learns the capability per image).
  ORCH_ORCHESTRATOR_PROMPT_RUNNER_IMAGES: optional(z.string()),
  CLAUDE_CODE_OAUTH_TOKEN: z.string().min(1).optional(),
  ANTHROPIC_API_KEY: z.string().min(1).optional(),
  OPENAI_API_KEY: z.string().min(1).optional(),
  ORCH_SANDBOX_IDLE_STOP_MINUTES: z.coerce.number().min(0).max(525600).default(0),
  ORCH_SANDBOX_CPUS: z.coerce.number().positive().default(2),
  ORCH_SANDBOX_MEMORY_MB: z.coerce.number().int().min(MIN_SANDBOX_MEMORY_MIB).default(2048),
  ORCH_SANDBOX_RESOURCE_MAX: z.string().optional(),
  ORCH_SANDBOX_PIDS_LIMIT: z.coerce.number().int().min(16).default(512),
  ORCH_MAX_SESSIONS_PER_SANDBOX: z.coerce
    .number()
    .int()
    .min(1)
    .max(MAX_SANDBOX_SESSIONS)
    .default(4),
  ORCH_MAX_SANDBOXES: z.coerce.number().int().min(1).default(5),
  ORCH_RUNNER_SERVER_URL: optional(z.string()),
  ORCH_FAKE_AGENT_ENABLED: bool.optional(),
  ORCH_RUNNER_TLS_MODE: z.enum(['required', 'compatibility', 'off']).default('required'),
  ORCH_RUNNER_TLS_PORT: z.coerce.number().int().min(0).max(65535).default(3443),
  ORCH_RUNNER_CA_CERT: optional(z.string()),
  ORCH_RUNNER_CA_KEY: optional(z.string()),
  ORCH_RUNNER_CA_CERT_FILE: optional(z.string()),
  ORCH_RUNNER_CA_KEY_FILE: optional(z.string()),
  ORCH_FAKE_SPEED: z.string().optional(),
  ORCH_AGENT_STARTUP_TIMEOUT_MS: z.string().optional(),
  ORCH_AGENT_CANCEL_GRACE_MS: z.string().optional(),
  ORCH_AGENT_DETACH_GRACE_MS: z.string().optional(),
  ORCH_AGENT_STOP_GRACE_MS: z.string().optional(),
  // Deprecated: deduced from ORCH_REDIS_URL. An explicit value still decides (resolveEventBus).
  ORCH_EVENT_BUS: optional(z.enum(['memory', 'redis'])),
  // Checked by resolveEventBus, only once Redis is selected; its errors never print the URL.
  ORCH_REDIS_URL: optional(z.string()),
  ORCH_INTERNAL_URL: optional(
    z
      .string()
      .regex(/^https?:\/\/[^/\\?#@,\s]+\/?$/i, 'Expected an http(s) URL without a path')
      .pipe(z.url())
      .transform((value) => new URL(value).origin),
  ),
  ORCH_SESSION_HISTORY_PAGE_MAX_BYTES: z.coerce
    .number()
    .int()
    .min(1024)
    .max(4 * 1024 ** 2)
    .default(4 * 1024 ** 2),
  ORCH_SESSION_HISTORY_MAX_BYTES: z.coerce
    .number()
    .int()
    .min(1024)
    .default(64 * 1024 ** 2),
  // Deprecated: deduced from ORCH_S3_BUCKET. An explicit value still decides (resolveBlobStore).
  ORCH_BLOB_STORE: optional(z.enum(['local', 's3'])),
  ORCH_BLOB_DIR: z.string().default('/var/lib/orch/blobs'),
  // Checked by resolveBlobStore, only once S3 is selected.
  ORCH_S3_BUCKET: optional(z.string()),
  ORCH_S3_REGION: optional(z.string()),
  ORCH_S3_ENDPOINT: optional(z.string()),
  ORCH_S3_ACCESS_KEY_ID: optional(z.string()),
  ORCH_S3_SECRET_ACCESS_KEY: optional(z.string()),
  ORCH_S3_FORCE_PATH_STYLE: optional(bool),
  ORCH_S3_PREFIX: optional(z.string()),
  ORCH_BLOB_MAX_OBJECT_BYTES: z.coerce.number().int().positive().default(MAX_ARTIFACT_BYTES),
  ORCH_BLOB_MAX_SESSION_BYTES: z.coerce
    .number()
    .int()
    .positive()
    .default(512 * 1024 ** 2),
  ORCH_BLOB_MAX_STORE_BYTES: z.coerce
    .number()
    .int()
    .positive()
    .default(8 * 1024 ** 3),
  ORCH_ATTACHMENT_MAX_USER_COUNT: z.coerce.number().int().positive().default(200),
  ORCH_ATTACHMENT_MAX_USER_BYTES: z.coerce
    .number()
    .int()
    .positive()
    .default(1024 ** 3),
  ORCH_ATTACHMENT_MAX_USER_TOTAL_COUNT: z.coerce.number().int().positive().default(10_000),
  ORCH_ATTACHMENT_MAX_USER_TOTAL_BYTES: z.coerce
    .number()
    .int()
    .positive()
    .default(2 * 1024 ** 3),
  ORCH_ATTACHMENT_UNREFERENCED_TTL_HOURS: z.coerce.number().int().min(1).default(6),
  ORCH_ATTACHMENT_REFERENCED_TTL_HOURS: z.coerce.number().int().min(0).default(0),
  ORCH_AUDIT_RETENTION_DAYS: z.coerce.number().int().min(0).max(36_500).default(0),
  ORCH_RUNNER_CHUNK_MAX_BYTES: z.coerce
    .number()
    .int()
    .min(1024)
    .default(32 * 1024 ** 2),
  ORCH_RUNNER_CHUNKS_TOTAL_BYTES: z.coerce
    .number()
    .int()
    .min(1024)
    .default(64 * 1024 ** 2),
  ORCH_RUNNER_EVENT_LOG_MAX_BYTES: z.coerce
    .number()
    .int()
    .min(1024)
    .default(256 * 1024 ** 2),
  ORCH_RUNNER_INBOUND_CONNECTION_BYTES: z.coerce
    .number()
    .int()
    .min(1024)
    .default(16 * 1024 ** 2),
  ORCH_RUNNER_INBOUND_CONNECTION_FRAMES: z.coerce.number().int().min(1).default(1024),
  ORCH_RUNNER_INBOUND_TOTAL_BYTES: z.coerce
    .number()
    .int()
    .min(1024)
    .default(128 * 1024 ** 2),
  ORCH_RUNNER_INBOUND_TOTAL_FRAMES: z.coerce.number().int().min(1).default(16384),
  ORCH_BROWSER_RELAY_MAX_FRAMES_PER_SECOND: z.coerce
    .number()
    .int()
    .min(1)
    .default(DEFAULT_RELAY_FRAMES_PER_SECOND),
  ORCH_BROWSER_RELAY_MAX_BYTES_PER_SECOND: z.coerce
    .number()
    .int()
    .min(LARGEST_BROWSER_FRAME_BYTES)
    .default(DEFAULT_RELAY_BYTES_PER_SECOND),
  ORCH_RUNNER_CLOCK_SKEW_SECONDS: z.coerce.number().int().min(1).default(300),
  ORCH_USAGE_ACCOUNTS_PER_DRIVER: z.coerce.number().int().min(1).default(10),
  ORCH_PUSH_SUBSCRIPTIONS_PER_USER: z.coerce.number().int().min(1).default(10),
  ORCH_WEB_DIST: z.string().default(fileURLToPath(new URL('../../../web/dist', import.meta.url))),
  ORCH_STOP_TIMEOUT_SECONDS: z.coerce.number().int().min(0).default(10),
  ORCH_MONITOR_INTERVAL_MS: z.coerce.number().int().min(100).default(2000),
  ORCH_RUNNER_CONNECT_TIMEOUT_SECONDS: z.coerce.number().int().min(5).default(180),
  ORCH_REPO_HEAD_LOOKUP: bool.default(true),
  ORCH_TOOL_OUTPUT_INLINE_BYTES: z.coerce
    .number()
    .int()
    .min(256)
    .default(16 * 1024),
  ORCH_GIT_HOST: optional(z.enum(['none', 'github'])),
  // The GitHub settings are plain text here and checked by resolveGitHost, only
  // once GitHub is selected: with ORCH_GIT_HOST=none they must not matter.
  ORCH_GITHUB_APP_ID: optional(z.string()),
  ORCH_GITHUB_APP_PRIVATE_KEY: optional(z.string()),
  ORCH_GITHUB_APP_PRIVATE_KEY_FILE: optional(z.string()),
  ORCH_GITHUB_API_URL: optional(z.string()),
  ORCH_GITHUB_HOST: optional(z.string()),
  ORCH_GITHUB_WEBHOOK_SECRET: optional(z.string()),
  ORCH_GITHUB_POLL_INTERVAL_SECONDS: z.coerce.number().int().min(1).max(86_400).default(60),
  // Checked by readEnvironmentKeys, whose errors name the variable, never the key.
  ORCH_ENVIRONMENT_KEY: optional(z.string()),
  ORCH_ENVIRONMENT_PREVIOUS_KEYS: optional(z.string()),
  // Checked by checkedUpstreamUrl.
  ORCH_MODEL_CATALOG_REFRESH_HOURS: z.coerce.number().int().min(1).max(8760).default(24),
  ORCH_MODEL_GATEWAY_ONLY: bool.default(false),
  ORCH_MODEL_GATEWAY_ANTHROPIC_URL: z.string().default('https://api.anthropic.com'),
  ORCH_MODEL_GATEWAY_OPENAI_URL: z.string().default('https://api.openai.com'),
  ORCH_MODEL_GATEWAY_TOKEN_IDLE_SECONDS: z.coerce
    .number()
    .int()
    .min(60)
    .default(24 * 60 * 60),
  ORCH_MODEL_USAGE_RETENTION_DAYS: z.coerce.number().int().min(1).default(400),
});

/**
 * Settings of the GitHub App the server acts as (`ORCH_GITHUB_*`).
 *
 * @remarks
 * `privateKey` and `webhookSecret` are secrets: registered for redaction at
 * start, never logged, never stored in the database.
 */
export interface GitHubAppConfig {
  /** App id (or client id): the issuer of the App's JWTs. */
  appId: string;
  /** The App's private key, PEM text. */
  privateKey: string;
  /** Base URL of the REST API, without a trailing slash. */
  apiUrl: string;
  /**
   * Host of the repositories' URLs (`https://HOST/owner/name`), lowercase,
   * with its port when it has one. A credential is only ever issued for a
   * repository URL on this host.
   */
  host: string;
  /** Secret that signs the App's webhook deliveries; null when webhooks are not set up. */
  webhookSecret: string | null;
}

/**
 * The git host the server works with (`ORCH_GIT_HOST`) and its settings.
 * `none` when no host is configured: the git host features report
 * "not configured" and everything else works.
 */
export type GitHostConfig = { provider: 'none' } | { provider: 'github'; github: GitHubAppConfig };

/**
 * The event bus and its settings: in-process for a single server, Redis for
 * several (whenever `ORCH_REDIS_URL` is set).
 *
 * @remarks
 * `url` is a secret when it carries a password: registered for redaction at
 * start, never logged.
 */
export type EventBusConfig = { kind: 'memory' } | { kind: 'redis'; url: string };

/**
 * Settings of an S3-compatible blob store (`ORCH_S3_*`): AWS S3, MinIO, R2.
 *
 * @remarks
 * `secretAccessKey` is a secret: registered for redaction at start, never
 * logged. Without keys the AWS SDK's default credential chain is used
 * (environment, shared files, instance roles).
 */
export interface S3BlobConfig {
  /** Bucket that holds the blobs; it must exist. */
  bucket: string;
  /** Signing region (`us-east-1` by default; R2 uses `auto`). */
  region: string;
  /** Endpoint of an S3-compatible service, or null for AWS S3. */
  endpoint: string | null;
  /** Access key id, or null to use the default credential chain. */
  accessKeyId: string | null;
  /** Secret access key, set together with `accessKeyId`. */
  secretAccessKey: string | null;
  /** Path-style addressing (`endpoint/bucket/key`), which MinIO needs. */
  forcePathStyle: boolean;
  /** Prefix of every key in the bucket, empty or ending with `/`. */
  prefix: string;
}

/**
 * Validated server configuration, read from `ORCH_*` environment variables.
 *
 * @remarks
 * Every option is documented in `deploy/compose/.env.example`. The interface
 * implementations (sandbox provider, event bus, blob store) are selected here.
 */
export interface AppConfig {
  /** Postgres connection string. */
  databaseUrl: string;
  /** Address the HTTP server binds to. */
  listenHost: string;
  /** Port the HTTP server binds to (0 picks a free port, used by tests). */
  listenPort: number;
  /** Dedicated HTTP listener and public origin configuration for dev-server previews. */
  preview: { listenPort: number; publicPort: number | null; host: string | null };
  /** Minimum log level. */
  logLevel: 'debug' | 'info' | 'warn' | 'error';
  /** Prometheus metrics: where they are served and with which token; null when off. */
  metrics: MetricsConfig | null;
  /** Trace export to an OTLP/HTTP collector; null when off. */
  tracing: TracingConfig | null;
  /**
   * Admin account seeded from `ORCH_ADMIN_EMAIL` / `ORCH_ADMIN_PASSWORD`, or
   * null when both are unset: the first admin is then created on the
   * first-run setup page with a one-time token printed in the logs.
   */
  admin: { email: string; password: string } | null;
  /** Whether the session cookie gets the `Secure` attribute (enable behind HTTPS). */
  cookieSecure: boolean;
  /** Socket peers allowed to supply X-Real-IP for login limits. */
  trustedProxies: BlockList;
  /** Browser-facing origin for proxied requests, or null to use the direct request origin. */
  publicOrigin: string | null;
  /** Extra HTTP and WebSocket hostnames supplied by the administrator. */
  allowedHosts: readonly string[];
  /** Concurrent user-facing streams across replicas. */
  streamLimits: { perUser: number; perToken: number };
  /** Lifetime of a login session. */
  sessionTtlHours: number;
  /**
   * Identifies this installation in resource labels, so installations never
   * touch each other. Every server of one installation has the same.
   */
  instanceId: string;
  /**
   * Base URL the other servers of the installation use to reach this one
   * (`ORCH_INTERNAL_URL`), or null to derive it from the host name and the
   * listening port. Used to forward requests that need a runner connected
   * to another server.
   */
  internalUrl: string | null;
  /** Offer the fake driver for new sessions. */
  fakeAgentEnabled: boolean;
  /**
   * Legacy: where sessions run. Always `in_sandbox` since the agent host mode
   * was removed; kept for the organization policy check that still reads it.
   */
  agentHost: { readonly defaultMode: 'in_sandbox' };
  /** Sandbox settings. */
  sandbox: {
    idleStopMinutes: number;
    /** Whether a deliberate server shutdown suspends all sandboxes of the instance. */
    suspendOnShutdown: 'all' | 'none';
    provider: 'docker' | 'kubernetes';
    /** Default isolation for newly created sandboxes. Policy can require hardened. */
    profile: SandboxProfile;
    /** Kubernetes API, storage and sandbox network settings. */
    kubernetes: KubernetesSandboxConfig;
    dockerHost: string;
    /** Network of sandboxes in `open` egress mode, with a route out. */
    network: string;
    /**
     * Network of sandboxes in `restricted` egress mode: internal (no route
     * out), shared with the server and the egress proxy only.
     */
    restrictedNetwork: string;
    /** Image for sessions using the fake driver. */
    image: string;
    /** Image with the real agent CLIs, for `claude-code` and `codex` sessions. */
    agentsImage: string;
    /** Registries from which projects may pull images. */
    allowedRegistries: ReadonlySet<string>;
    /** Whether admins may opt their projects into repository Dockerfile builds. */
    dockerfileBuilds: boolean;
    /**
     * Whether the retired `ORCH_ORCHESTRATOR_PROMPT_RUNNER_IMAGES` is set: it is
     * ignored (the capability is learned per image, `runner_image_capabilities`)
     * and the orchestrator tools warn once at start.
     */
    retiredPromptRunnerImagesSet: boolean;
    cpus: number;
    memoryBytes: number;
    /** Hard CPU and memory maximum for live resize requests. */
    resourceMax: SandboxComputeLimits;
    pidsLimit: number;
    maxActive: number;
    maxSessions: number;
    /** Base URL runners dial (as seen from inside a sandbox). */
    runnerServerUrl: string;
    /** Runner-facing listener and CA configuration. Null disables the TLS listener. */
    runnerTls: {
      port: number;
      required: boolean;
      externalCa: { certificate: string; key: string; fromFiles: boolean } | null;
    } | null;
    /** Extra environment passed to every runner (for example `ORCH_FAKE_SPEED`). */
    runnerEnv: Record<string, string>;
    stopTimeoutSeconds: number;
    monitorIntervalMs: number;
    runnerConnectTimeoutSeconds: number;
  };
  /**
   * Agent credentials, read from the server's environment. Served on demand
   * to the runner of a session whose driver needs one, when it starts the
   * agent (`EnvAgentCredentialProvider`, docs/protocol.md, "Agent
   * credential"); never in a container's environment, never logged, never
   * stored in the database.
   */
  agentCredentials: {
    claudeCodeOauthToken: string | null;
    /**
     * Anthropic API key for every user (`ANTHROPIC_API_KEY`): `claude-code`
     * sessions then use the model gateway. The agent accounts store (Q2)
     * replaces it with per-user keys.
     */
    anthropicApiKey: string | null;
    /** OpenAI API key for every user (`OPENAI_API_KEY`): `codex` sessions then use the model gateway. */
    openaiApiKey: string | null;
  };
  /**
   * Network egress of sandboxes (docs/protocol.md, "Network egress").
   * In `restricted` mode new sandboxes are created on
   * `sandbox.restrictedNetwork` and reach the internet only through the
   * egress proxy, which asks the server for each destination.
   */
  egress: {
    /** `ORCH_EGRESS_MODE`; `open` (the default) keeps direct egress. */
    mode: EgressMode;
    /** The installation's allowlist (`ORCH_EGRESS_ALLOWLIST`, parsed). */
    allowlist: readonly EgressRule[];
    /** URL of the proxy, given to sandboxes as `HTTP_PROXY` and `HTTPS_PROXY`. */
    proxyUrl: string;
    /**
     * Host of `proxyUrl`: only a socket peer at one of its addresses may
     * call the decision route.
     */
    proxyHost: string;
    /**
     * Shared file the servers initialize with the proxy's credential
     * (`ORCH_EGRESS_TOKEN_FILE`, on a volume the proxy mounts read-only);
     * the decision route requires it. Null: no credential, the route
     * refuses everyone, and `restricted` mode is refused.
     */
    tokenFile: string | null;
  };
  /** Event bus implementation and its settings. */
  eventBus: EventBusConfig;
  /**
   * Start-up warnings of the deprecated selectors `ORCH_EVENT_BUS` and
   * `ORCH_BLOB_STORE`: set only when an explicit value contradicts what
   * `ORCH_REDIS_URL` or `ORCH_S3_BUCKET` imply (the explicit value still
   * decides). Logged once by the bus and blob store factories.
   */
  selectorWarnings: { eventBus: string | null; blobStore: string | null };
  /** Byte limits for stored session history and each page sent to a reader. */
  history: { maxSessionBytes: number; maxPageBytes: number };
  /** Blob store settings. */
  blob: {
    /**
     * Store the configuration selects. With a bucket and no explicit
     * `ORCH_BLOB_STORE` this is `s3`, but `createBlobStore` may keep an
     * installation that already holds local blobs on the local store
     * (`storeExplicit` false).
     */
    store: 'local' | 's3';
    /** Whether `ORCH_BLOB_STORE` set the store (it then always decides). */
    storeExplicit: boolean;
    /** Directory of the local store. */
    dir: string;
    /** Settings of the S3 store; null for the local one. */
    s3: S3BlobConfig | null;
    toolOutputInlineBytes: number;
    maxObjectBytes: number;
    maxSessionBytes: number;
    maxStoreBytes: number;
  };
  /**
   * Composer attachments no prompt has used yet that each user may hold at
   * once, the number and bytes of all their attachments, used ones included, and how long the retention job keeps an upload no prompt used (from
   * its upload) and one a prompt used (from its last use; 0 keeps it while its
   * owner exists) (SEC-08).
   */
  attachments: {
    maxUserCount: number;
    maxUserBytes: number;
    maxUserTotalCount: number;
    maxUserTotalBytes: number;
    unreferencedTtlHours: number;
    referencedTtlHours: number;
  };
  /**
   * Days the audit log keeps an event (`ORCH_AUDIT_RETENTION_DAYS`); 0, the
   * default, keeps every event. The hourly `audit.retain` job deletes older
   * ones and records that it did.
   */
  audit: { retentionDays: number };
  /** UTF-8 byte budgets for chunk reassembly per event and across all connections. */
  runnerChunks: { maxEventBytes: number; maxTotalBytes: number };
  /** Runner frames received and not handled yet, per connection and across connections (SEC-02). */
  runnerInbound: InboundLimits;
  /**
   * Most frames, and bytes, of one live browser stream the server relays
   * per second; the excess is dropped (see `FrameRateLimiter`).
   */
  browserRelay: FrameRateLimits;
  /**
   * How far ahead of the server's clock a runner event's `ts` may be, in
   * seconds. A later event fails its session (SEC-09): the runner's `ts`
   * becomes the event time, `last_activity_at` and the order of usage
   * readings, so a sandbox must not pin them in the future.
   */
  runnerClockSkewSeconds: number;
  /** Usage projection limits. */
  usage: {
    /**
     * Usage rows (accounts) kept per user and driver, the newest readings
     * first: a sandbox can report any number of account labels (SEC-09).
     */
    maxAccountsPerDriver: number;
  };
  /** Directory of the built web app, served at `/`. */
  webDist: string;
  /** Git host integration. */
  gitHost: GitHostConfig;
  /** Seconds between refreshes of an open GitHub pull request without a webhook. */
  githubPollIntervalSeconds: number;
  /** Optional Web Push encryption settings. */
  push: PushConfig & {
    /**
     * Push subscriptions kept per user, the newest: each one gets a push per
     * notification (SEC-09).
     */
    maxSubscriptionsPerUser: number;
  };
  /**
   * Keys of the project environment values (`ORCH_ENVIRONMENT_KEY`,
   * `ORCH_ENVIRONMENT_PREVIOUS_KEYS`); without a current key no value can be
   * stored. Secrets: never logged.
   */
  environmentKeys: EnvironmentKeys;
  /** Optional external environment providers, configured on the server. */
  externalSecrets: ExternalSecretsConfig;
  /**
   * The model gateway (docs/protocol.md, "Model gateway"): where it relays
   * each vendor API, and how long its tokens and usage rows live.
   */
  modelGateway: {
    /** Age at which an account model catalog becomes eligible for refresh. */
    catalogRefreshHours: number;
    /** Whether all real agents must use the model gateway. */
    only: boolean;
    /** Base URL of each vendor API, without a trailing slash (`ORCH_MODEL_GATEWAY_*_URL`). */
    upstreams: Readonly<Record<ModelGatewayApi, string>>;
    /** Credentials for explicitly configured model providers. */
    credentials: ModelProviderCredentials;
    /**
     * A gateway token expires after this many seconds without a request
     * (`ORCH_MODEL_GATEWAY_TOKEN_IDLE_SECONDS`); its session's end, or its
     * sandbox's, revokes it before.
     */
    tokenIdleSeconds: number;
    /** Usage rows older than this many days are deleted (`ORCH_MODEL_USAGE_RETENTION_DAYS`). */
    usageRetentionDays: number;
  };
  /** Project settings. */
  projects: {
    /**
     * Whether a project created without a default branch reads it from its
     * repository's `HEAD` (one HTTPS request); otherwise `main`.
     */
    repoHeadLookup: boolean;
  };
}

/**
 * Variables of the removed agent host execution mode: the server ignores
 * them, see {@link retiredAgentHostVariables}.
 */
export const RETIRED_AGENT_HOST_VARIABLE = /^ORCH_AGENT_(EXECUTION_MODE$|HOST_)/;

/**
 * Names the variables of the removed agent host mode that are still set.
 *
 * @remarks
 * The mode ran the agent process in a separate service; sessions now always
 * run in their sandbox. The variables are ignored, whatever their value, so
 * that an old `.env` never stops the server from starting; the server logs
 * one warning that names them.
 *
 * @param env - Environment, usually `process.env`.
 * @returns The names that are set, sorted; empty when none is.
 */
export function retiredAgentHostVariables(env: NodeJS.ProcessEnv): string[] {
  return Object.keys(env)
    .filter((name) => RETIRED_AGENT_HOST_VARIABLE.test(name) && env[name] !== undefined)
    .sort();
}

/**
 * Reads and validates the configuration from environment variables.
 *
 * @param env - Environment, usually `process.env`.
 * @returns The validated configuration.
 * @throws Error listing every invalid or missing variable.
 */
export function loadConfig(env: NodeJS.ProcessEnv): AppConfig {
  const parsed = ConfigSchema.safeParse(env);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid configuration: ${details}`);
  }
  const c = parsed.data;
  const baseline = {
    cpus: c.ORCH_SANDBOX_CPUS,
    memoryBytes: c.ORCH_SANDBOX_MEMORY_MB * 1024 * 1024,
  };
  const maxSetting = c.ORCH_SANDBOX_RESOURCE_MAX?.trim();
  let resourceMax = baseline;
  if (maxSetting) {
    try {
      resourceMax = SandboxComputeLimitsSchema.parse(JSON.parse(maxSetting));
      if (resourceMax.cpus < baseline.cpus || resourceMax.memoryBytes < baseline.memoryBytes) {
        throw new Error('maximum below sandbox defaults');
      }
    } catch {
      throw new Error(
        'Invalid configuration: ORCH_SANDBOX_RESOURCE_MAX must be a JSON object with cpus and memoryBytes at least as large as the sandbox defaults',
      );
    }
  }
  const runnerTls = resolveRunnerTls(c);
  const runnerPort = runnerTls?.port ?? c.ORCH_LISTEN_PORT;
  const runnerServerUrl = resolveRunnerUrl(
    c.ORCH_RUNNER_SERVER_URL,
    runnerPort,
    runnerTls !== null,
  );
  if (c.ORCH_SANDBOX_PROVIDER === 'kubernetes') {
    if (!/^[a-z0-9](?:[a-z0-9_.-]{0,61}[a-z0-9])?$/.test(c.ORCH_INSTANCE_ID)) {
      throw new Error('Invalid configuration: ORCH_INSTANCE_ID must be a Kubernetes label value');
    }
    if (c.ORCH_SANDBOX_CPUS < 0.001) {
      throw new Error('Invalid configuration: ORCH_SANDBOX_CPUS must be at least one millicpu');
    }
    if (
      c.ORCH_SANDBOX_PROFILE === 'hardened' &&
      (c.ORCH_KUBERNETES_POD_PIDS_LIMIT === undefined ||
        c.ORCH_KUBERNETES_POD_PIDS_LIMIT > c.ORCH_SANDBOX_PIDS_LIMIT)
    ) {
      throw new Error(
        'Invalid configuration: hardened Kubernetes sandboxes require ORCH_KUBERNETES_POD_PIDS_LIMIT to declare a kubelet podPidsLimit no greater than ORCH_SANDBOX_PIDS_LIMIT',
      );
    }
  }
  if ((c.ORCH_ADMIN_EMAIL === undefined) !== (c.ORCH_ADMIN_PASSWORD === undefined)) {
    const missing = c.ORCH_ADMIN_EMAIL === undefined ? 'ORCH_ADMIN_EMAIL' : 'ORCH_ADMIN_PASSWORD';
    throw new Error(
      `Invalid configuration: ${missing}: set ORCH_ADMIN_EMAIL and ORCH_ADMIN_PASSWORD together ` +
        'to seed the admin, or leave both empty to create it on the first-run setup page',
    );
  }
  const gitHost = resolveGitHost(c);
  const observabilityProblems: string[] = [];
  const metrics = readMetricsConfig(
    { host: c.ORCH_METRICS_HOST, port: c.ORCH_METRICS_PORT, token: c.ORCH_METRICS_TOKEN },
    observabilityProblems,
  );
  const tracing = readTracingConfig(
    {
      endpoint: c.ORCH_TRACING_OTLP_ENDPOINT,
      headers: c.ORCH_TRACING_OTLP_HEADERS,
      sampleRatio: c.ORCH_TRACING_SAMPLE_RATIO ?? 1,
      serviceName: c.ORCH_TRACING_SERVICE_NAME,
    },
    observabilityProblems,
  );
  if (observabilityProblems.length > 0) {
    throw new Error(`Invalid configuration: ${observabilityProblems.join('; ')}`);
  }
  const { eventBus, warning: eventBusWarning } = resolveEventBus(c);
  const { store: blobStore, warning: blobStoreWarning } = resolveBlobStore(c);
  const s3 = resolveS3(c, blobStore);
  let environmentKeys: EnvironmentKeys;
  try {
    environmentKeys = readEnvironmentKeys(c.ORCH_ENVIRONMENT_KEY, c.ORCH_ENVIRONMENT_PREVIOUS_KEYS);
  } catch (error) {
    throw new Error(`Invalid configuration: ${(error as Error).message}`, { cause: error });
  }
  let egressAllowlist: EgressRule[];
  try {
    egressAllowlist = parseEgressAllowlist(c.ORCH_EGRESS_ALLOWLIST);
  } catch (error) {
    throw new Error(`Invalid configuration: ORCH_EGRESS_ALLOWLIST: ${(error as Error).message}`, {
      cause: error,
    });
  }
  if (c.ORCH_EGRESS_MODE === 'restricted' && c.ORCH_EGRESS_TOKEN_FILE === undefined) {
    throw new Error(
      'Invalid configuration: ORCH_EGRESS_TOKEN_FILE: required in restricted egress mode ' +
        '(the file the egress proxy reads its credential from)',
    );
  }
  const orphanStopMinutes =
    c.ORCH_SANDBOX_ORPHAN_STOP_MINUTES ?? (c.ORCH_SANDBOX_PROVIDER === 'docker' ? 30 : 0);
  if (orphanStopMinutes > 0 && orphanStopMinutes * 60 < c.ORCH_RUNNER_CONNECT_TIMEOUT_SECONDS) {
    throw new Error(
      'Invalid configuration: ORCH_SANDBOX_ORPHAN_STOP_MINUTES must be 0 or at least ORCH_RUNNER_CONNECT_TIMEOUT_SECONDS after converting minutes to seconds',
    );
  }
  const runnerEnv: Record<string, string> = {
    ORCH_LOG_LEVEL: c.ORCH_LOG_LEVEL,
    ORCH_SANDBOX_ORPHAN_STOP_MINUTES: String(orphanStopMinutes),
  };
  for (const key of [
    'ORCH_FAKE_SPEED',
    'ORCH_AGENT_STARTUP_TIMEOUT_MS',
    'ORCH_AGENT_CANCEL_GRACE_MS',
    'ORCH_AGENT_DETACH_GRACE_MS',
    'ORCH_AGENT_STOP_GRACE_MS',
  ] as const) {
    const value = c[key];
    if (value !== undefined) runnerEnv[key] = value;
  }
  runnerEnv.ORCH_RUNNER_CHUNK_MAX_BYTES = String(
    Math.min(c.ORCH_RUNNER_CHUNK_MAX_BYTES, c.ORCH_RUNNER_CHUNKS_TOTAL_BYTES),
  );
  runnerEnv.ORCH_RUNNER_EVENT_LOG_MAX_BYTES = String(c.ORCH_RUNNER_EVENT_LOG_MAX_BYTES);
  return {
    databaseUrl: c.ORCH_DATABASE_URL,
    listenHost: c.ORCH_LISTEN_HOST,
    listenPort: c.ORCH_LISTEN_PORT,
    preview: {
      listenPort: c.ORCH_PREVIEW_PORT ?? (c.ORCH_LISTEN_PORT === 0 ? 0 : 3101),
      publicPort: c.ORCH_PREVIEW_PUBLIC_PORT ?? null,
      host: c.ORCH_PREVIEW_HOST ?? null,
    },
    logLevel: c.ORCH_LOG_LEVEL,
    metrics,
    tracing,
    admin:
      c.ORCH_ADMIN_EMAIL === undefined || c.ORCH_ADMIN_PASSWORD === undefined
        ? null
        : { email: c.ORCH_ADMIN_EMAIL.toLowerCase(), password: c.ORCH_ADMIN_PASSWORD },
    cookieSecure: c.ORCH_COOKIE_SECURE,
    trustedProxies: c.ORCH_TRUSTED_PROXIES,
    publicOrigin: c.ORCH_PUBLIC_ORIGIN,
    allowedHosts: c.ORCH_ALLOWED_HOSTS,
    sessionTtlHours: c.ORCH_SESSION_TTL_HOURS,
    streamLimits: { perUser: c.ORCH_MAX_USER_STREAMS, perToken: c.ORCH_MAX_TOKEN_STREAMS },
    instanceId: c.ORCH_INSTANCE_ID,
    internalUrl: c.ORCH_INTERNAL_URL ?? null,
    fakeAgentEnabled: c.ORCH_FAKE_AGENT_ENABLED ?? env.NODE_ENV !== 'production',
    agentHost: { defaultMode: 'in_sandbox' },
    sandbox: {
      idleStopMinutes: c.ORCH_SANDBOX_IDLE_STOP_MINUTES,
      suspendOnShutdown:
        c.ORCH_SANDBOX_SUSPEND_ON_SHUTDOWN ??
        (c.ORCH_SANDBOX_PROVIDER === 'docker' && eventBus.kind === 'memory' ? 'all' : 'none'),
      provider: c.ORCH_SANDBOX_PROVIDER,
      profile: c.ORCH_SANDBOX_PROFILE,
      kubernetes: {
        namespace: c.ORCH_KUBERNETES_NAMESPACE,
        kubeconfigPath: c.ORCH_KUBERNETES_KUBECONFIG,
        instanceId: c.ORCH_INSTANCE_ID,
        serverNamespace: c.ORCH_KUBERNETES_SERVER_NAMESPACE ?? c.ORCH_KUBERNETES_NAMESPACE,
        serverPort: c.ORCH_KUBERNETES_SERVER_PORT ?? runnerPort,
        volumeMiB: c.ORCH_KUBERNETES_VOLUME_MIB,
        volumeQuotaEnforced: c.ORCH_KUBERNETES_VOLUME_QUOTA_ENFORCED,
        userNamespaces: c.ORCH_KUBERNETES_USER_NAMESPACES,
        podPidsLimit: c.ORCH_KUBERNETES_POD_PIDS_LIMIT,
        storageClass: c.ORCH_KUBERNETES_STORAGE_CLASS,
        egressCidrs: c.ORCH_KUBERNETES_EGRESS_CIDRS,
      },
      dockerHost: c.ORCH_DOCKER_HOST,
      network: c.ORCH_SANDBOX_NETWORK,
      restrictedNetwork: c.ORCH_SANDBOX_RESTRICTED_NETWORK,
      image: c.ORCH_SANDBOX_IMAGE,
      allowedRegistries: new Set(c.ORCH_SANDBOX_ALLOWED_REGISTRIES),
      dockerfileBuilds: c.ORCH_SANDBOX_DOCKERFILE_BUILDS,
      agentsImage: c.ORCH_SANDBOX_AGENTS_IMAGE,
      retiredPromptRunnerImagesSet: c.ORCH_ORCHESTRATOR_PROMPT_RUNNER_IMAGES !== undefined,
      cpus: c.ORCH_SANDBOX_CPUS,
      memoryBytes: baseline.memoryBytes,
      resourceMax,
      pidsLimit: c.ORCH_SANDBOX_PIDS_LIMIT,
      maxActive: c.ORCH_MAX_SANDBOXES,
      maxSessions: c.ORCH_MAX_SESSIONS_PER_SANDBOX,
      runnerServerUrl,
      runnerTls,
      runnerEnv,
      stopTimeoutSeconds: c.ORCH_STOP_TIMEOUT_SECONDS,
      monitorIntervalMs: c.ORCH_MONITOR_INTERVAL_MS,
      runnerConnectTimeoutSeconds: c.ORCH_RUNNER_CONNECT_TIMEOUT_SECONDS,
    },
    agentCredentials: {
      claudeCodeOauthToken: c.CLAUDE_CODE_OAUTH_TOKEN ?? null,
      anthropicApiKey: c.ANTHROPIC_API_KEY ?? null,
      openaiApiKey: c.OPENAI_API_KEY ?? null,
    },
    egress: {
      mode: c.ORCH_EGRESS_MODE ?? 'open',
      allowlist: egressAllowlist,
      proxyUrl: new URL(c.ORCH_EGRESS_PROXY_URL).origin,
      proxyHost: new URL(c.ORCH_EGRESS_PROXY_URL).hostname.replace(/^\[|\]$/g, ''),
      tokenFile: c.ORCH_EGRESS_TOKEN_FILE ?? null,
    },
    eventBus,
    selectorWarnings: { eventBus: eventBusWarning, blobStore: blobStoreWarning },
    history: {
      maxSessionBytes: c.ORCH_SESSION_HISTORY_MAX_BYTES,
      maxPageBytes: c.ORCH_SESSION_HISTORY_PAGE_MAX_BYTES,
    },
    blob: {
      store: blobStore,
      storeExplicit: c.ORCH_BLOB_STORE !== undefined,
      dir: c.ORCH_BLOB_DIR,
      s3,
      toolOutputInlineBytes: c.ORCH_TOOL_OUTPUT_INLINE_BYTES,
      maxObjectBytes: c.ORCH_BLOB_MAX_OBJECT_BYTES,
      maxSessionBytes: c.ORCH_BLOB_MAX_SESSION_BYTES,
      maxStoreBytes: c.ORCH_BLOB_MAX_STORE_BYTES,
    },
    attachments: {
      maxUserCount: c.ORCH_ATTACHMENT_MAX_USER_COUNT,
      maxUserBytes: c.ORCH_ATTACHMENT_MAX_USER_BYTES,
      maxUserTotalCount: c.ORCH_ATTACHMENT_MAX_USER_TOTAL_COUNT,
      maxUserTotalBytes: c.ORCH_ATTACHMENT_MAX_USER_TOTAL_BYTES,
      unreferencedTtlHours: c.ORCH_ATTACHMENT_UNREFERENCED_TTL_HOURS,
      referencedTtlHours: c.ORCH_ATTACHMENT_REFERENCED_TTL_HOURS,
    },
    audit: { retentionDays: c.ORCH_AUDIT_RETENTION_DAYS },
    runnerChunks: {
      maxEventBytes: c.ORCH_RUNNER_CHUNK_MAX_BYTES,
      maxTotalBytes: c.ORCH_RUNNER_CHUNKS_TOTAL_BYTES,
    },
    runnerInbound: {
      connectionBytes: c.ORCH_RUNNER_INBOUND_CONNECTION_BYTES,
      connectionFrames: c.ORCH_RUNNER_INBOUND_CONNECTION_FRAMES,
      totalBytes: c.ORCH_RUNNER_INBOUND_TOTAL_BYTES,
      totalFrames: c.ORCH_RUNNER_INBOUND_TOTAL_FRAMES,
    },
    browserRelay: {
      framesPerSecond: c.ORCH_BROWSER_RELAY_MAX_FRAMES_PER_SECOND,
      bytesPerSecond: c.ORCH_BROWSER_RELAY_MAX_BYTES_PER_SECOND,
    },
    runnerClockSkewSeconds: c.ORCH_RUNNER_CLOCK_SKEW_SECONDS,
    usage: { maxAccountsPerDriver: c.ORCH_USAGE_ACCOUNTS_PER_DRIVER },
    webDist: c.ORCH_WEB_DIST,
    gitHost,
    githubPollIntervalSeconds: c.ORCH_GITHUB_POLL_INTERVAL_SECONDS,
    push: {
      ...loadPushConfig(env.ORCH_PUSH_ENCRYPTION_KEY),
      maxSubscriptionsPerUser: c.ORCH_PUSH_SUBSCRIPTIONS_PER_USER,
    },
    environmentKeys,
    externalSecrets: readExternalSecretsConfig(env),
    modelGateway: {
      catalogRefreshHours: c.ORCH_MODEL_CATALOG_REFRESH_HOURS,
      only: c.ORCH_MODEL_GATEWAY_ONLY,
      credentials: modelProviderCredentials(env),
      upstreams: {
        anthropic: checkedUpstreamUrl(
          'ORCH_MODEL_GATEWAY_ANTHROPIC_URL',
          c.ORCH_MODEL_GATEWAY_ANTHROPIC_URL,
        ),
        openai: checkedUpstreamUrl(
          'ORCH_MODEL_GATEWAY_OPENAI_URL',
          c.ORCH_MODEL_GATEWAY_OPENAI_URL,
        ),
      },
      tokenIdleSeconds: c.ORCH_MODEL_GATEWAY_TOKEN_IDLE_SECONDS,
      usageRetentionDays: c.ORCH_MODEL_USAGE_RETENTION_DAYS,
    },
    projects: { repoHeadLookup: c.ORCH_REPO_HEAD_LOOKUP },
  };
}

/**
 * Checks the base URL of a vendor API the model gateway relays to.
 *
 * @param variable - Name of the variable, for the error.
 * @param value - Configured URL.
 * @returns The URL without a trailing slash.
 * @throws Error naming the variable when the value is not an http(s) URL
 *   without credentials, query or fragment.
 */
function checkedUpstreamUrl(variable: string, value: string): string {
  const url = URL.parse(value);
  if (
    url === null ||
    (url.protocol !== 'https:' && url.protocol !== 'http:') ||
    url.username !== '' ||
    url.password !== '' ||
    url.search !== '' ||
    url.hash !== ''
  ) {
    throw new Error(
      `Invalid configuration: ${variable}: must be an http(s) URL without credentials, query or fragment`,
    );
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

function resolveRunnerTls(c: z.infer<typeof ConfigSchema>): AppConfig['sandbox']['runnerTls'] {
  if (c.ORCH_RUNNER_TLS_MODE === 'off') return null;
  const certificate = c.ORCH_RUNNER_CA_CERT;
  const key = c.ORCH_RUNNER_CA_KEY;
  const certificateFile = c.ORCH_RUNNER_CA_CERT_FILE;
  const keyFile = c.ORCH_RUNNER_CA_KEY_FILE;
  if (
    (certificate === undefined) !== (key === undefined) ||
    (certificateFile === undefined) !== (keyFile === undefined) ||
    (certificate !== undefined && certificateFile !== undefined)
  ) {
    throw new Error(
      'Invalid configuration: set ORCH_RUNNER_CA_CERT and ORCH_RUNNER_CA_KEY, or their _FILE variants, as a pair',
    );
  }
  if (c.ORCH_RUNNER_TLS_PORT !== 0 && c.ORCH_RUNNER_TLS_PORT === c.ORCH_LISTEN_PORT) {
    throw new Error(
      'Invalid configuration: ORCH_RUNNER_TLS_PORT must differ from ORCH_LISTEN_PORT',
    );
  }
  return {
    port: c.ORCH_RUNNER_TLS_PORT,
    required: c.ORCH_RUNNER_TLS_MODE === 'required',
    externalCa:
      certificate !== undefined && key !== undefined
        ? { certificate, key, fromFiles: false }
        : certificateFile !== undefined && keyFile !== undefined
          ? { certificate: certificateFile, key: keyFile, fromFiles: true }
          : null,
  };
}

function resolveRunnerUrl(raw: string | undefined, port: number, tls: boolean): string {
  const url = URL.parse(
    raw ?? `${tls ? 'wss' : 'ws'}://server:${String(port || (tls ? 3443 : 3000))}`,
  );
  const secure = url?.protocol === 'wss:' || url?.protocol === 'https:';
  if (
    url === null ||
    (!secure && (tls || (url.protocol !== 'ws:' && url.protocol !== 'http:'))) ||
    url.username !== '' ||
    url.password !== '' ||
    url.search !== '' ||
    url.hash !== '' ||
    (tls && url.pathname !== '/')
  ) {
    throw new Error(
      'Invalid configuration: ORCH_RUNNER_SERVER_URL must be a secure origin with runner TLS enabled',
    );
  }
  if (tls) {
    const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
    if (isIP(host) === 0 && !/^[a-z0-9._-]+$/i.test(host)) {
      throw new Error(
        'Invalid configuration: ORCH_RUNNER_SERVER_URL must name a DNS host or IP address',
      );
    }
  }
  return url.href.replace(/\/+$/, '');
}

/**
 * Deduces the event bus: Redis whenever `ORCH_REDIS_URL` is set, in-process
 * otherwise. The deprecated `ORCH_EVENT_BUS` still decides when set, with a
 * warning when it contradicts the URL.
 *
 * @param c - Parsed environment.
 * @returns The event bus configuration, and the warning of a contradicting
 *   `ORCH_EVENT_BUS` (null otherwise).
 * @throws Error when Redis is selected without a valid `ORCH_REDIS_URL`; the
 *   message never contains the URL, which can carry a password.
 */
function resolveEventBus(c: z.infer<typeof ConfigSchema>): {
  eventBus: EventBusConfig;
  warning: string | null;
} {
  if (c.ORCH_EVENT_BUS === 'memory') {
    return {
      eventBus: { kind: 'memory' },
      warning:
        c.ORCH_REDIS_URL === undefined
          ? null
          : 'ORCH_EVENT_BUS=memory keeps the in-process event bus although ORCH_REDIS_URL is ' +
            'set. ORCH_EVENT_BUS is deprecated: Redis is used whenever ORCH_REDIS_URL is set. ' +
            'Unset ORCH_REDIS_URL to stay in memory, or ORCH_EVENT_BUS to use Redis.',
    };
  }
  if (c.ORCH_EVENT_BUS === undefined && c.ORCH_REDIS_URL === undefined) {
    return { eventBus: { kind: 'memory' }, warning: null };
  }
  const url = c.ORCH_REDIS_URL;
  if (url === undefined) {
    throw new Error('Invalid configuration: ORCH_REDIS_URL: required with ORCH_EVENT_BUS=redis');
  }
  const parsed = URL.parse(url);
  if (parsed === null || (parsed.protocol !== 'redis:' && parsed.protocol !== 'rediss:')) {
    throw new Error('Invalid configuration: ORCH_REDIS_URL: must be a redis:// or rediss:// URL');
  }
  return { eventBus: { kind: 'redis', url }, warning: null };
}

/**
 * Deduces the blob store: S3 whenever `ORCH_S3_BUCKET` is set, the local disk
 * otherwise. The deprecated `ORCH_BLOB_STORE` still decides when set, with a
 * warning when it contradicts the bucket.
 *
 * @param c - Parsed environment.
 * @returns The store, and the warning of a contradicting `ORCH_BLOB_STORE`
 *   (null otherwise). `s3` without a bucket is refused by {@link resolveS3}.
 */
function resolveBlobStore(c: z.infer<typeof ConfigSchema>): {
  store: 'local' | 's3';
  warning: string | null;
} {
  const store = c.ORCH_BLOB_STORE ?? (c.ORCH_S3_BUCKET === undefined ? 'local' : 's3');
  const warning =
    c.ORCH_BLOB_STORE === 'local' && c.ORCH_S3_BUCKET !== undefined
      ? 'ORCH_BLOB_STORE=local keeps blobs on the local disk although ORCH_S3_BUCKET is set. ' +
        'ORCH_BLOB_STORE is deprecated: S3 is used whenever ORCH_S3_BUCKET is set. Unset ' +
        'ORCH_S3_BUCKET to stay on disk, or ORCH_BLOB_STORE to use S3.'
      : null;
  return { store, warning };
}

/**
 * Checks the settings of the S3 blob store, when it is selected.
 *
 * @param c - Parsed environment.
 * @param store - The store {@link resolveBlobStore} selected.
 * @returns The S3 settings, or null for the local store.
 * @throws Error listing every missing or invalid `ORCH_S3_*` variable; the
 *   secret key never appears in it.
 */
function resolveS3(c: z.infer<typeof ConfigSchema>, store: 'local' | 's3'): S3BlobConfig | null {
  if (store !== 's3') return null;
  const problems: string[] = [];
  if (c.ORCH_S3_BUCKET === undefined) {
    problems.push('ORCH_S3_BUCKET: required with ORCH_BLOB_STORE=s3');
  }
  let endpoint: string | null = null;
  if (c.ORCH_S3_ENDPOINT !== undefined) {
    const url = URL.parse(c.ORCH_S3_ENDPOINT);
    if (
      url === null ||
      (url.protocol !== 'http:' && url.protocol !== 'https:') ||
      url.username !== '' ||
      url.password !== ''
    ) {
      problems.push('ORCH_S3_ENDPOINT: must be an http(s) URL without credentials');
    } else {
      endpoint = c.ORCH_S3_ENDPOINT.replace(/\/+$/, '');
    }
  }
  if ((c.ORCH_S3_ACCESS_KEY_ID === undefined) !== (c.ORCH_S3_SECRET_ACCESS_KEY === undefined)) {
    problems.push(
      'ORCH_S3_ACCESS_KEY_ID: set together with ORCH_S3_SECRET_ACCESS_KEY, or leave both empty for the default credential chain',
    );
  }
  const prefix = c.ORCH_S3_PREFIX ?? '';
  if (prefix !== '' && !/^(?:[A-Za-z0-9._-]+\/)+$/.test(prefix)) {
    problems.push('ORCH_S3_PREFIX: must be path segments of [A-Za-z0-9._-] ending with /');
  }
  if (problems.length > 0 || c.ORCH_S3_BUCKET === undefined) {
    throw new Error(`Invalid configuration: ${problems.join('; ')}`);
  }
  return {
    bucket: c.ORCH_S3_BUCKET,
    region: c.ORCH_S3_REGION ?? 'us-east-1',
    endpoint,
    accessKeyId: c.ORCH_S3_ACCESS_KEY_ID ?? null,
    secretAccessKey: c.ORCH_S3_SECRET_ACCESS_KEY ?? null,
    forcePathStyle: c.ORCH_S3_FORCE_PATH_STYLE ?? endpoint !== null,
    prefix,
  };
}

/**
 * Selects the git host and checks its settings.
 *
 * @remarks
 * `ORCH_GIT_HOST` chooses; when it is absent, GitHub is selected as soon as a
 * GitHub App id or key is set, so configuring the App is enough. With `none`
 * the GitHub variables are ignored, valid or not: none of them is checked
 * before this decision. Messages name variables only: the key and the
 * webhook secret never appear in an error.
 *
 * @param c - Parsed environment.
 * @returns The git host configuration.
 * @throws Error listing every missing or invalid GitHub variable.
 */
function resolveGitHost(c: z.infer<typeof ConfigSchema>): GitHostConfig {
  const hasApp =
    c.ORCH_GITHUB_APP_ID !== undefined ||
    c.ORCH_GITHUB_APP_PRIVATE_KEY !== undefined ||
    c.ORCH_GITHUB_APP_PRIVATE_KEY_FILE !== undefined;
  const provider = c.ORCH_GIT_HOST ?? (hasApp ? 'github' : 'none');
  if (provider === 'none') return { provider };

  const problems: string[] = [];
  if (c.ORCH_GITHUB_APP_ID === undefined) {
    problems.push('ORCH_GITHUB_APP_ID: required for the GitHub git host');
  } else if (!GITHUB_APP_ID_PATTERN.test(c.ORCH_GITHUB_APP_ID)) {
    problems.push('ORCH_GITHUB_APP_ID: must be an App id or a client id');
  }
  let privateKey = '';
  if (
    c.ORCH_GITHUB_APP_PRIVATE_KEY !== undefined &&
    c.ORCH_GITHUB_APP_PRIVATE_KEY_FILE !== undefined
  ) {
    problems.push(
      'ORCH_GITHUB_APP_PRIVATE_KEY: set either this or ORCH_GITHUB_APP_PRIVATE_KEY_FILE, not both',
    );
  } else if (c.ORCH_GITHUB_APP_PRIVATE_KEY !== undefined) {
    privateKey = checkedPrivateKey(
      'ORCH_GITHUB_APP_PRIVATE_KEY',
      c.ORCH_GITHUB_APP_PRIVATE_KEY,
      problems,
    );
  } else if (c.ORCH_GITHUB_APP_PRIVATE_KEY_FILE !== undefined) {
    let text: string | null = null;
    try {
      text = readFileSync(c.ORCH_GITHUB_APP_PRIVATE_KEY_FILE, 'utf8');
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? 'error';
      problems.push(`ORCH_GITHUB_APP_PRIVATE_KEY_FILE: cannot read the file (${code})`);
    }
    if (text !== null) {
      privateKey = checkedPrivateKey('ORCH_GITHUB_APP_PRIVATE_KEY_FILE', text, problems);
    }
  } else {
    problems.push(
      'ORCH_GITHUB_APP_PRIVATE_KEY: required for the GitHub git host (or ORCH_GITHUB_APP_PRIVATE_KEY_FILE)',
    );
  }
  const apiUrl = checkedApiUrl(c.ORCH_GITHUB_API_URL ?? DEFAULT_GITHUB_API_URL, problems);
  const host = checkedRepositoryHost(c.ORCH_GITHUB_HOST, apiUrl, problems);
  const webhookSecret = c.ORCH_GITHUB_WEBHOOK_SECRET ?? null;
  if (webhookSecret !== null && webhookSecret.length < GITHUB_WEBHOOK_SECRET_MIN_LENGTH) {
    problems.push(
      `ORCH_GITHUB_WEBHOOK_SECRET: must have ${GITHUB_WEBHOOK_SECRET_MIN_LENGTH} characters or more`,
    );
  }
  if (problems.length > 0 || c.ORCH_GITHUB_APP_ID === undefined) {
    throw new Error(`Invalid configuration: ${problems.join('; ')}`);
  }
  return {
    provider,
    github: {
      appId: c.ORCH_GITHUB_APP_ID,
      privateKey,
      apiUrl,
      host,
      webhookSecret,
    },
  };
}

/**
 * Resolves the host of the repositories' URLs (`ORCH_GITHUB_HOST`).
 *
 * @remarks
 * Default: `github.com` for the API of github.com, otherwise the host of
 * the API URL (GitHub Enterprise Server serves both on one host). It is
 * what decides that a repository URL belongs to this GitHub, so a token is
 * never issued for a URL git would send to another host.
 *
 * @param value - Configured host, if any.
 * @param apiUrl - The API base URL, already checked.
 * @param problems - Receives a message when the host is invalid.
 * @returns The host in lowercase, with its port when it has one.
 */
function checkedRepositoryHost(
  value: string | undefined,
  apiUrl: string,
  problems: string[],
): string {
  if (value === undefined) {
    // An invalid API URL is already reported; no host can be derived from it.
    const api = URL.parse(apiUrl)?.host ?? '';
    return api === URL.parse(DEFAULT_GITHUB_API_URL)?.host ? GITHUB_COM_HOST : api;
  }
  const host = value.toLowerCase();
  // Exactly what `URL.host` gives for a repository URL: a name and, when it
  // is not the default one, a port. Nothing else (a scheme, a path, a user).
  if (!/^[a-z0-9.-]+(?::\d+)?$/.test(host) || URL.parse(`https://${host}`)?.host !== host) {
    problems.push(
      'ORCH_GITHUB_HOST: must be the host of repository URLs, for example github.com (no scheme, no path, no default port)',
    );
  }
  return host;
}

/**
 * Normalises a configured private key and checks that it parses.
 *
 * @param name - Variable the key came from, for the problem message.
 * @param value - The key as configured.
 * @param problems - Receives a message when the key is invalid.
 * @returns The PEM text.
 */
function checkedPrivateKey(name: string, value: string, problems: string[]): string {
  const pem = normalizePrivateKeyPem(value);
  try {
    parseAppPrivateKey(pem);
  } catch (error) {
    problems.push(`${name}: ${(error as Error).message}`);
  }
  return pem;
}

/**
 * Checks the API base URL and removes its trailing slashes.
 *
 * @param value - Configured URL.
 * @param problems - Receives a message when the URL is invalid.
 * @returns The base URL without a trailing slash.
 */
function checkedApiUrl(value: string, problems: string[]): string {
  const url = URL.parse(value);
  const valid =
    url !== null &&
    (url.protocol === 'https:' || url.protocol === 'http:') &&
    url.username === '' &&
    url.password === '' &&
    url.search === '' &&
    url.hash === '';
  if (!valid) {
    problems.push(
      'ORCH_GITHUB_API_URL: must be an http(s) URL without credentials, query or fragment',
    );
    return value;
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}
