import type {
  SandboxComputeLimits,
  SandboxProfile,
  SandboxRegistryCredential,
} from '@app/protocol';

/** UID and primary GID of the agent in the official sandbox images. */
export const SANDBOX_AGENT_ID = 1001;

/** Bounding-set exceptions for sudo and package installation in standard sandboxes. */
export const STANDARD_SANDBOX_CAPABILITIES = [
  'CHOWN',
  'DAC_OVERRIDE',
  'FOWNER',
  'FSETID',
  'SETGID',
  'SETUID',
] as const;

/** Size of a hardened sandbox's temporary filesystem, charged to its memory budget. */
export const HARDENED_TMP_MIB = 256;

/**
 * Injection token of the configured {@link SandboxProvider}.
 */
export const SANDBOX_PROVIDER = Symbol('SANDBOX_PROVIDER');

/**
 * Everything a provider needs to create one sandbox.
 *
 * @remarks
 * The server never execs into a sandbox: the runner inside it dials out using
 * the values in `env`. Secrets in `env` (the runner token, agent credentials
 * in M8) must only ever be passed here, at creation, never baked into images.
 */
export interface SandboxSpec {
  /** Sandbox id (UUID); the provider derives resource names and labels from it. */
  sandboxId: string;
  /** Container image reference. */
  image: string;
  /** Configured image reference for diagnostics when creating from a verified ID. */
  imageReference?: string;
  /** Check that the runner bundle still exists before starting a custom image. */
  verifyRunner?: boolean;
  /** Require this existing workspace volume when recreating the compute unit. */
  existingVolumeRef?: string;
  /** Environment variables of the sandbox's main process. */
  env: Record<string, string>;
  /** Resource limits. */
  resources: SandboxResources;
  /** Isolation profile. Omitted by callers that use standard isolation. */
  profile?: SandboxProfile;
  /**
   * True to create the sandbox without a route out (`restricted` egress
   * mode): it reaches the server and the egress proxy only. Absent or false:
   * the provider's network with direct egress.
   */
  restrictedEgress?: boolean;
  /**
   * Command override, for tests and debugging only. When absent the image's
   * entrypoint (the runner) runs.
   */
  command?: string[];
  /**
   * The credential volume of a `cli_login` agent account to mount at
   * `AGENT_HOME_DIR` (`/agent-home`), created when missing: the agent CLI
   * keeps its own credentials there (docs/protocol.md, "Agent accounts").
   * Removing the sandbox never removes it ({@link SandboxProvider.removeAgentHome} does).
   */
  agentHome?: { accountId: string; readOnly?: true };
}

/** Resource limits of a sandbox. */
export interface SandboxResources {
  /** CPU limit, in CPUs (fractions allowed). */
  cpus: number;
  /** Memory limit, in bytes. Docker disables swap; Kubernetes uses the kubelet swap policy. */
  memoryBytes: number;
  /** Storage cap in bytes, when requested and supported by the provider. */
  diskBytes?: number;
  /** Maximum number of processes (Kubernetes: configured at the kubelet). */
  pidsLimit: number;
}

/** Provider resource names of a created sandbox. */
export interface SandboxHandle {
  /** Sandbox id. */
  sandboxId: string;
  /** Provider reference of the compute unit (Docker: container name `orch-sbx-…`). */
  providerRef: string;
  /** Provider reference of the persistent storage (Docker volume or Kubernetes PVC name). */
  volumeRef: string;
}

/**
 * Observed state of a sandbox's compute unit.
 *
 * @remarks
 * `missing` means the provider has no such sandbox (removed out of band).
 */
export interface SandboxState {
  /** Coarse state. */
  status: 'created' | 'running' | 'exited' | 'missing' | 'other';
  /** When the container is missing, true if its persistent volume is also gone. */
  volumeMissing?: boolean;
  /** Exit code when `exited`, otherwise null. */
  exitCode: number | null;
  /** True when the kernel OOM killer stopped the main process. */
  oomKilled: boolean;
  /** Provider error message, if any. */
  error: string | null;
  /** When the unit last started (ISO 8601), if known. */
  startedAt: string | null;
  /** When the unit last stopped (ISO 8601), if known. */
  finishedAt: string | null;
}

/** A sandbox found by {@link SandboxProvider.list}. */
export interface ListedSandbox {
  /** Sandbox id read from the resource labels. */
  sandboxId: string;
  /** Provider reference of the compute unit. */
  providerRef: string;
  /** Observed state. */
  state: SandboxState;
}

/** Where a provider runs its sandboxes, see `SandboxProvider.location`. */
export interface SandboxProviderLocation {
  /** Docker engine host or Kubernetes namespace. */
  host: string;
  /** Short label, for example `Docker · this host`. */
  label: string;
}

/** A project-scoped Dockerfile build input. */
export interface SandboxImageBuild {
  /** Project id, used to scope the image cache. */
  projectId: string;
  /** Repository root as a tar archive of tracked files. */
  context: Buffer;
  /** Path of the validated Dockerfile in the archive. */
  dockerfile: string;
  /** Resource limits for build steps. */
  resources: SandboxResources;
  /** Build RUN steps have no network when restricted egress is active. */
  restrictedEgress?: boolean;
  /** Receives Docker build output. */
  onOutput: (line: string) => void;
}

/** The provider refused the live resize without changing the sandbox. */
export class SandboxResizeRefused extends Error {}

/**
 * An image could not be prepared or cannot run the official sandbox runner.
 * The message is safe for the session owner and retried only on a new start.
 */
export class SandboxImageError extends Error {
  override readonly name = 'SandboxImageError';
}

/** A configured sandbox image is absent from the provider. */
export class SandboxImageMissingError extends SandboxImageError {}

/** A sandbox image carries a runner outside the server's compatibility epoch. */
export class SandboxImageIncompatibleError extends SandboxImageError {}

/**
 * Explains how to replace a runner image of the wrong epoch.
 *
 * @param image - Configured image reference.
 * @param agents - Whether the sandbox uses the agents base.
 * @returns The actionable failure message.
 */
export function incompatibleSandboxImageMessage(image: string, agents: boolean): string {
  const command = agents ? '--profile agents up --build' : 'up --build';
  return `The sandbox image ${image} is incompatible with this server. Rebuild it with ${command}, or select an image built from the same version as the server.`;
}

/**
 * Creates a sandbox with the provider's verified image reference when available.
 *
 * @param provider - The sandbox's provider.
 * @param spec - The requested sandbox.
 * @param agents - Whether the sandbox uses the agents base.
 * @param signal - Cancellation signal of the owning attempt.
 * @param imageName - Display reference, when preparation resolved it to an image ID.
 * @returns The created sandbox handle.
 * @throws SandboxImageError if the provider can verify the image and refuses it.
 */
export async function createSandbox(
  provider: SandboxProvider,
  spec: SandboxSpec,
  agents: boolean,
  signal?: AbortSignal,
  imageName = spec.image,
): Promise<SandboxHandle> {
  const image = await provider.resolveRunnerImage?.(spec.image, agents, signal, imageName);
  return provider.create(
    image === undefined ? spec : { ...spec, image, imageReference: imageName },
    signal,
  );
}

/**
 * Creates and manages sandboxes: isolated environments where a runner and its
 * agents execute.
 *
 * @remarks
 * Implementations must be idempotent: every method may be retried after a
 * crash of the server (jobs are retried by pg-boss). Lifecycle operations
 * must honor the optional attempt signal. Every resource carries
 * labels that identify the managing installation (`orch.instance`), so
 * `list` and cleanup never touch resources of another installation.
 * Implementations: `DockerSandboxProvider` and `KubernetesSandboxProvider`.
 */
export interface SandboxProvider {
  /** Provider name stored in `sandboxes.provider`, for example `docker`. */
  readonly name: string;

  /** Checks the runtime's isolation and resource prerequisites before starting the server. */
  checkPrerequisites?(profile: SandboxProfile): Promise<void>;

  /**
   * Describes where this provider runs sandboxes, for the admin screen.
   * @returns The engine or namespace (`host`, never with credentials) and a short label.
   */
  location?(): SandboxProviderLocation;

  /**
   * Checks with a single bounded request that the provider answers, for the
   * admin screen. Never lists or inspects sandboxes.
   * @param signal - Aborts the request (the caller's deadline).
   * @throws Error when the provider does not answer before the signal.
   */
  probe?(signal: AbortSignal): Promise<void>;

  /**
   * Checks a locally inspectable runner image and returns its immutable reference.
   * Providers without image metadata defer to the runner authentication check.
   */
  resolveRunnerImage?(
    reference: string,
    agents: boolean,
    signal?: AbortSignal,
    imageName?: string,
  ): Promise<string>;

  /**
   * Pulls and verifies a project image against the installed official base.
   * @returns The verified immutable image id.
   */
  pullImage?(
    reference: string,
    base: string,
    login: (SandboxRegistryCredential & { registry: string }) | null,
    signal: AbortSignal,
  ): Promise<string>;

  /**
   * Builds or reuses a repository image and verifies it against the official base.
   * @returns The verified immutable image id and whether the cached image was used.
   */
  buildImage?(
    spec: SandboxImageBuild,
    base: string,
    signal: AbortSignal,
  ): Promise<{ image: string; cached: boolean }>;

  /**
   * Creates the sandbox's storage and compute unit without starting it.
   * Returns the existing handle if it was already created.
   */
  create(spec: SandboxSpec, signal?: AbortSignal): Promise<SandboxHandle>;

  /** Starts the compute unit. No-op if already running. */
  start(sandboxId: string, signal?: AbortSignal): Promise<void>;

  /** Stops the compute unit, waiting at most `timeoutSeconds` before killing it. No-op if absent. */
  stop(sandboxId: string, timeoutSeconds: number, signal?: AbortSignal): Promise<void>;

  /**
   * Changes CPU and memory on an owned, running sandbox without restarting it.
   * @returns Whether the limits are already effective or accepted for asynchronous application.
   * @throws SandboxResizeRefused when in-place resize is unavailable or refused.
   */
  resize(
    sandboxId: string,
    limits: SandboxComputeLimits,
    signal?: AbortSignal,
  ): Promise<'applied' | 'scheduled'>;

  /** Returns the observed state; `missing` if the unit does not exist. */
  inspect(sandboxId: string): Promise<SandboxState>;

  /**
   * Returns addresses of the running sandbox provisioned with the given token.
   * Returns no addresses when the provider cannot verify that identity.
   */
  runnerAddresses(sandboxId: string, token: string): Promise<string[]>;

  /**
   * Checks that a sandbox created with `restrictedEgress` would have no way
   * out but the egress proxy, as far as the provider can verify it.
   *
   * @throws Error naming what is wrong (Docker: the restricted network is
   *   missing, not internal, not this installation's, or gives the bridge an
   *   address of the Docker host).
   */
  checkRestrictedEgress(): Promise<void>;

  /**
   * Returns the sandbox whose running compute unit has an address on the
   * restricted network (`SandboxSpec.restrictedEgress`): the egress proxy
   * sees its clients by that address.
   *
   * @param address - An IP address, as a socket peer gives it.
   * @returns The sandbox id, or null when no running sandbox has it.
   */
  sandboxAt(address: string): Promise<string | null>;

  /**
   * Removes the compute unit (forcefully) and, when `removeVolume` is true, the
   * storage. No-op for parts that do not exist.
   */
  remove(
    sandboxId: string,
    options: { removeVolume: boolean },
    signal?: AbortSignal,
  ): Promise<void>;

  /** Lists every sandbox of this installation, whatever its state. */
  list(): Promise<ListedSandbox[]>;

  /**
   * Removes the credential volume of an agent account. No-op when it does
   * not exist.
   *
   * @throws Error while a container still uses it (the caller tries again
   *   later), or when it belongs to another installation.
   */
  removeAgentHome(accountId: string, signal?: AbortSignal): Promise<void>;
}
