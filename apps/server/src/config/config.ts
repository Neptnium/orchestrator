import { fileURLToPath } from 'node:url';
import { z } from 'zod';

/** Injection token of the validated {@link AppConfig}. */
export const APP_CONFIG = Symbol('APP_CONFIG');

/** Placeholder password shipped in `.env.example`; the server warns while it is in use. */
export const PLACEHOLDER_ADMIN_PASSWORD = 'change-me-now';

const bool = z
  .enum(['true', 'false', '1', '0'])
  .transform((value) => value === 'true' || value === '1');

const ConfigSchema = z.object({
  ORCH_DATABASE_URL: z.string().min(1),
  ORCH_LISTEN_HOST: z.string().default('0.0.0.0'),
  ORCH_LISTEN_PORT: z.coerce.number().int().min(0).max(65535).default(3000),
  ORCH_LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  ORCH_ADMIN_EMAIL: z.email(),
  ORCH_ADMIN_PASSWORD: z.string().min(8),
  ORCH_COOKIE_SECURE: bool.default(false),
  ORCH_PUBLIC_ORIGIN: z
    .string()
    .regex(/^https?:\/\/[^/\\?#@,\s]+\/?$/i, 'Expected an HTTP(S) origin')
    .pipe(z.url())
    .transform((value) => new URL(value).origin)
    .or(z.literal('').transform(() => null))
    .default(null),
  ORCH_SESSION_TTL_HOURS: z.coerce
    .number()
    .int()
    .min(1)
    .default(24 * 30),
  ORCH_INSTANCE_ID: z
    .string()
    .regex(/^[a-z0-9][a-z0-9_.-]*$/)
    .default('default'),
  ORCH_SANDBOX_PROVIDER: z.enum(['docker']).default('docker'),
  ORCH_DOCKER_HOST: z.string().default('tcp://socket-proxy:2375'),
  ORCH_SANDBOX_NETWORK: z.string().default('orch-sandboxes'),
  ORCH_SANDBOX_IMAGE: z.string().default('orch-sandbox:local'),
  ORCH_SANDBOX_AGENTS_IMAGE: z.string().default('orch-sandbox-agents:local'),
  CLAUDE_CODE_OAUTH_TOKEN: z.string().min(1).optional(),
  ORCH_SANDBOX_CPUS: z.coerce.number().positive().default(2),
  ORCH_SANDBOX_MEMORY_MB: z.coerce.number().int().min(64).default(2048),
  ORCH_SANDBOX_PIDS_LIMIT: z.coerce.number().int().min(16).default(512),
  ORCH_MAX_SANDBOXES: z.coerce.number().int().min(1).default(5),
  ORCH_RUNNER_SERVER_URL: z.string().default('ws://server:3000'),
  ORCH_FAKE_SPEED: z.string().optional(),
  ORCH_AGENT_STARTUP_TIMEOUT_MS: z.string().optional(),
  ORCH_AGENT_CANCEL_GRACE_MS: z.string().optional(),
  ORCH_AGENT_DETACH_GRACE_MS: z.string().optional(),
  ORCH_AGENT_STOP_GRACE_MS: z.string().optional(),
  ORCH_EVENT_BUS: z.enum(['memory']).default('memory'),
  ORCH_BLOB_STORE: z.enum(['local']).default('local'),
  ORCH_BLOB_DIR: z.string().default('/var/lib/orch/blobs'),
  ORCH_WEB_DIST: z.string().default(fileURLToPath(new URL('../../../web/dist', import.meta.url))),
  ORCH_STOP_TIMEOUT_SECONDS: z.coerce.number().int().min(0).default(10),
  ORCH_MONITOR_INTERVAL_MS: z.coerce.number().int().min(100).default(2000),
  ORCH_RUNNER_CONNECT_TIMEOUT_SECONDS: z.coerce.number().int().min(5).default(180),
  ORCH_TOOL_OUTPUT_INLINE_BYTES: z.coerce
    .number()
    .int()
    .min(256)
    .default(16 * 1024),
});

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
  /** Minimum log level. */
  logLevel: 'debug' | 'info' | 'warn' | 'error';
  /** Seeded admin account. */
  admin: { email: string; password: string };
  /** Whether the session cookie gets the `Secure` attribute (enable behind HTTPS). */
  cookieSecure: boolean;
  /** Browser-facing origin for proxied requests, or null to use the direct request origin. */
  publicOrigin: string | null;
  /** Lifetime of a login session. */
  sessionTtlHours: number;
  /** Identifies this installation in resource labels, so installations never touch each other. */
  instanceId: string;
  /** Sandbox settings. */
  sandbox: {
    provider: 'docker';
    dockerHost: string;
    network: string;
    /** Image for sessions using the fake driver. */
    image: string;
    /** Image with the real agent CLIs, for `claude-code` and `codex` sessions. */
    agentsImage: string;
    cpus: number;
    memoryBytes: number;
    pidsLimit: number;
    maxActive: number;
    /** Base URL runners dial (as seen from inside a sandbox). */
    runnerServerUrl: string;
    /** Extra environment passed to every runner (for example `ORCH_FAKE_SPEED`). */
    runnerEnv: Record<string, string>;
    stopTimeoutSeconds: number;
    monitorIntervalMs: number;
    runnerConnectTimeoutSeconds: number;
  };
  /**
   * Agent credentials, passed to a sandbox only as container environment at
   * creation, and only to sandboxes whose sessions use the matching driver.
   * Never logged, never stored in the database.
   */
  agentCredentials: { claudeCodeOauthToken: string | null };
  /** Event bus implementation. */
  eventBus: 'memory';
  /** Blob store settings. */
  blob: { store: 'local'; dir: string; toolOutputInlineBytes: number };
  /** Directory of the built web app, served at `/`. */
  webDist: string;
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
  const runnerEnv: Record<string, string> = { ORCH_LOG_LEVEL: c.ORCH_LOG_LEVEL };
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
  return {
    databaseUrl: c.ORCH_DATABASE_URL,
    listenHost: c.ORCH_LISTEN_HOST,
    listenPort: c.ORCH_LISTEN_PORT,
    logLevel: c.ORCH_LOG_LEVEL,
    admin: { email: c.ORCH_ADMIN_EMAIL.toLowerCase(), password: c.ORCH_ADMIN_PASSWORD },
    cookieSecure: c.ORCH_COOKIE_SECURE,
    publicOrigin: c.ORCH_PUBLIC_ORIGIN,
    sessionTtlHours: c.ORCH_SESSION_TTL_HOURS,
    instanceId: c.ORCH_INSTANCE_ID,
    sandbox: {
      provider: c.ORCH_SANDBOX_PROVIDER,
      dockerHost: c.ORCH_DOCKER_HOST,
      network: c.ORCH_SANDBOX_NETWORK,
      image: c.ORCH_SANDBOX_IMAGE,
      agentsImage: c.ORCH_SANDBOX_AGENTS_IMAGE,
      cpus: c.ORCH_SANDBOX_CPUS,
      memoryBytes: c.ORCH_SANDBOX_MEMORY_MB * 1024 * 1024,
      pidsLimit: c.ORCH_SANDBOX_PIDS_LIMIT,
      maxActive: c.ORCH_MAX_SANDBOXES,
      runnerServerUrl: c.ORCH_RUNNER_SERVER_URL,
      runnerEnv,
      stopTimeoutSeconds: c.ORCH_STOP_TIMEOUT_SECONDS,
      monitorIntervalMs: c.ORCH_MONITOR_INTERVAL_MS,
      runnerConnectTimeoutSeconds: c.ORCH_RUNNER_CONNECT_TIMEOUT_SECONDS,
    },
    agentCredentials: { claudeCodeOauthToken: c.CLAUDE_CODE_OAUTH_TOKEN ?? null },
    eventBus: c.ORCH_EVENT_BUS,
    blob: {
      store: c.ORCH_BLOB_STORE,
      dir: c.ORCH_BLOB_DIR,
      toolOutputInlineBytes: c.ORCH_TOOL_OUTPUT_INLINE_BYTES,
    },
    webDist: c.ORCH_WEB_DIST,
  };
}
