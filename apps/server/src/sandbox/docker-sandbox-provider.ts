import { type SandboxComputeLimits } from '@app/protocol';
import { SandboxResizeRefused } from './sandbox-provider.js';
import { createHash } from 'node:crypto';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { Readable } from 'node:stream';
import {
  AGENT_HOME_DIR,
  AGENT_HOME_VOLUME_PREFIX,
  LABEL_PREFIX,
  SANDBOX_CONTAINER_PREFIX,
  SANDBOX_RUNNER_EPOCH,
  SANDBOX_RUNNER_EPOCH_LABEL,
  type SandboxProfile,
  type SandboxRegistryCredential,
} from '@app/protocol';
import Docker from 'dockerode';
import { parseDockerHost } from './docker-host.js';
import { readDockerImageProgress } from './docker-image-progress.js';
import {
  LABEL_INSTANCE,
  LABEL_MANAGED,
  LABEL_ROLE,
  LABEL_SANDBOX_ID,
  LABEL_SANDBOX_IMAGE,
  SANDBOX_DATA_DIR,
  SANDBOX_ID_PATTERN,
} from './sandbox-resources.js';
import {
  HARDENED_TMP_MIB,
  incompatibleSandboxImageMessage,
  SANDBOX_AGENT_ID,
  STANDARD_SANDBOX_CAPABILITIES,
  SandboxImageError,
  SandboxImageIncompatibleError,
  SandboxImageMissingError,
  type ListedSandbox,
  type SandboxHandle,
  type SandboxImageBuild,
  type SandboxProvider,
  type SandboxProviderLocation,
  type SandboxSpec,
  type SandboxState,
} from './sandbox-provider.js';

type DockerPrerequisites = {
  SecurityOptions?: string[];
  CgroupDriver?: string;
  CgroupVersion?: string;
  CpuCfsQuota?: boolean;
  MemoryLimit?: boolean;
  SwapLimit?: boolean;
  PidsLimit?: boolean;
};

/** Label holding the agent account of a credential volume (`orch.agent-account.id`). */
export const LABEL_AGENT_ACCOUNT_ID = `${LABEL_PREFIX}agent-account.id`;

/**
 * Size caps of the json-file log driver for sandbox containers.
 *
 * @remarks
 * The runner streams everything that matters to the server; container logs are
 * for debugging only, and an agent printing in a loop must not fill the host
 * disk.
 */
export const SANDBOX_LOG_OPTIONS: Readonly<Record<string, string>> = {
  'max-size': '10m',
  'max-file': '3',
};

/**
 * Minimal logger accepted by {@link DockerSandboxProvider}; NestJS's `Logger`
 * satisfies it.
 */
export interface DockerSandboxLogger {
  /** Logs an informational message. */
  log(message: string): void;
  /** Logs a warning. */
  warn(message: string): void;
}

/** Configuration of a {@link DockerSandboxProvider}. */
export interface DockerSandboxProviderConfig {
  /**
   * Docker endpoint: `tcp://host:port` for the socket proxy (production), or
   * `unix:///path/to/docker.sock` (tests). See {@link parseDockerHost}.
   */
  dockerHost: string;
  /** Existing Docker network sandboxes join (`ORCH_SANDBOX_NETWORK`), with direct egress. */
  network: string;
  /**
   * Existing internal Docker network of sandboxes created with
   * `restrictedEgress` (`ORCH_SANDBOX_RESTRICTED_NETWORK`): no route out,
   * only the server and the egress proxy. Absent: such a spec is refused.
   */
  restrictedNetwork?: string;
  /**
   * Installation id, stored in the `orch.instance` label. Two installations on
   * one Docker host must use different ids: every method refuses to act on a
   * sandbox carrying another id.
   */
  instanceId: string;
  /** Absolute deadline per Docker HTTP request in milliseconds (default 15 seconds). */
  requestTimeoutMs?: number;
  /** Optional logger. Messages never contain environment values. */
  logger?: DockerSandboxLogger;
}

/**
 * Error raised by {@link DockerSandboxProvider}.
 *
 * @remarks
 * The message names the operation and the sandbox id and carries Docker's
 * reason, with every environment value of the sandbox redacted (they hold
 * tokens). The original dockerode error is deliberately not attached as
 * `cause`, so no request detail can leak through error serialization.
 */
export class DockerSandboxError extends Error {
  /** Provider operation that failed, for example `create`. */
  readonly operation: string;
  /** Sandbox the operation was about. */
  readonly sandboxId: string;
  /** HTTP status returned by Docker or the socket proxy, if any. */
  readonly statusCode: number | null;

  /**
   * Creates the error; the message is built from the parts.
   *
   * @param operation - Provider operation that failed.
   * @param sandboxId - Sandbox the operation was about.
   * @param detail - Human-readable reason, already redacted.
   * @param statusCode - HTTP status from Docker or the proxy, if any.
   */
  constructor(operation: string, sandboxId: string, detail: string, statusCode: number | null) {
    super(`Docker sandbox ${operation} failed for sandbox ${sandboxId}: ${detail}`);
    this.name = 'DockerSandboxError';
    this.operation = operation;
    this.sandboxId = sandboxId;
    this.statusCode = statusCode;
  }
}

/** Pattern of a POSIX environment variable name. */
const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Docker's zero time, used for "never started" or "never finished". */
const DOCKER_ZERO_TIME_PREFIX = '0001-01-01T00:00:00';
const RUNNER_PATH = '/opt/runner/runner.mjs';
const VERIFY_RUNNER_LABEL = `${LABEL_PREFIX}verify-runner`;
const IMAGE_ID = /^sha256:[a-f0-9]{64}$/;
const IMAGE_PULL_TIMEOUT_MS = 120_000;
const IMAGE_BUILD_TIMEOUT_MS = 180_000;

/** A Docker request exceeded its own deadline. */
class DockerRequestDeadlineError extends Error {
  constructor() {
    super('Docker request deadline exceeded');
  }
}

/** Fields used from Docker image inspection, including omitted OCI metadata. */
interface ImageInfo {
  Id: string;
  RootFS?: { Layers?: string[] };
  Config?: {
    Entrypoint?: string[] | null;
    Labels?: Record<string, string> | null;
    User?: string;
    Volumes?: Record<string, unknown> | null;
  };
}

/**
 * Returns the container name of a sandbox: `orch-sbx-<sandboxId>`.
 *
 * @param sandboxId - Sandbox id.
 * @returns The container name.
 */
export function sandboxContainerName(sandboxId: string): string {
  return `${SANDBOX_CONTAINER_PREFIX}${sandboxId}`;
}

/**
 * Returns the volume name of a sandbox: `orch-sbx-<sandboxId>-data`.
 *
 * @param sandboxId - Sandbox id.
 * @returns The volume name.
 */
export function sandboxVolumeName(sandboxId: string): string {
  return `${SANDBOX_CONTAINER_PREFIX}${sandboxId}-data`;
}

/**
 * Returns the credential volume name of an agent account: `orch-home-<accountId>`.
 *
 * @param accountId - Agent account id.
 * @returns The volume name.
 */
export function agentHomeVolumeName(accountId: string): string {
  return `${AGENT_HOME_VOLUME_PREFIX}${accountId}`;
}

/**
 * Maps a Docker container `State` to a {@link SandboxState}.
 *
 * @remarks
 * Docker reports `0001-01-01T00:00:00Z` for a time that never happened; it is
 * mapped to null. The exit code is only meaningful once the container exited
 * (Docker reports 0 for a container that never ran). `dead` (a container
 * Docker failed to remove), `paused`, `restarting` and `removing` map to
 * `other`.
 *
 * @param state - The `State` object of a container inspect response.
 * @returns The observed sandbox state.
 */
export function mapContainerState(state: Docker.ContainerInspectInfo['State']): SandboxState {
  const status: SandboxState['status'] =
    state.Status === 'created' || state.Status === 'running' || state.Status === 'exited'
      ? state.Status
      : 'other';
  return {
    status,
    exitCode: status === 'exited' ? state.ExitCode : null,
    oomKilled: state.OOMKilled,
    error: state.Error === '' ? null : state.Error,
    startedAt: dockerTime(state.StartedAt),
    finishedAt: dockerTime(state.FinishedAt),
  };
}

/** State reported for a sandbox whose container does not exist. */
const MISSING_STATE: SandboxState = {
  status: 'missing',
  exitCode: null,
  oomKilled: false,
  error: null,
  startedAt: null,
  finishedAt: null,
};

/**
 * {@link SandboxProvider} backed by Docker containers and named volumes,
 * driven through the Docker Engine API (dockerode).
 *
 * @remarks
 * In production the endpoint is the socket proxy, whose allowlist
 * (`socket-proxy-flags.ts`, docs/docker.md) permits exactly the calls made
 * here, all addressed by name (`orch-sbx-<id>`, `orch-sbx-<id>-data`):
 *
 * - `POST /volumes/create`, `GET /volumes/{name}`, `DELETE /volumes/{name}`
 *   (`orch-sbx-<id>-data`, and an agent account's credential volume
 *   `orch-home-<account id>`, mounted at `/agent-home` when the spec asks)
 * - `POST /containers/create`, `GET /containers/{name}/json`,
 *   `POST /containers/{name}/start`, `POST /containers/{name}/stop`,
 *   `POST /containers/{name}/update`,
 *   `DELETE /containers/{name}`, `GET /containers/json`
 * - `GET /_ping` ({@link DockerSandboxProvider.ping})
 *
 * The official base must already be present. Custom project images are
 * pulled or built, then pinned to the verified image id before creation.
 *
 * Every resource carries `orch.managed=true`, `orch.instance=<instanceId>`,
 * `orch.sandbox.id=<id>` and `orch.role=sandbox`. Before acting on an existing
 * container or volume, the provider checks those labels and refuses resources
 * of another installation (or unmanaged ones that happen to use the name).
 *
 * Every HTTP request has an absolute deadline, including connection and
 * response body. Lifecycle calls also accept the owning job's signal.
 */
export class DockerSandboxProvider implements SandboxProvider {
  /** Provider name stored in `sandboxes.provider`. */
  readonly name = 'docker';

  /**
   * Describes the Docker engine sandboxes run on.
   * @returns `this host` for a unix socket, else the TCP host name (no port, no credentials).
   */
  location(): SandboxProviderLocation {
    const host = this.endpoint.socketPath === undefined ? String(this.endpoint.host) : 'this host';
    return { host, label: `Docker · ${host}` };
  }

  /**
   * Sends one `GET /_ping`, aborted with the caller's signal.
   * @param signal - The caller's deadline.
   * @throws Error when Docker does not answer in time.
   */
  async probe(signal: AbortSignal): Promise<void> {
    await this.request(
      (abortSignal) =>
        // dockerode 5 accepts abortSignal here, although its declaration omits it.
        (this.docker.ping as (options: { abortSignal: AbortSignal }) => Promise<unknown>)({
          abortSignal,
        }),
      signal,
    );
  }

  private readonly docker: Docker;
  private readonly endpoint: Docker.DockerOptions;
  private readonly requestTimeoutMs: number;
  private readonly network: string;
  private readonly restrictedNetwork: string | null;
  private readonly instanceId: string;
  private readonly logger: DockerSandboxLogger | undefined;

  /**
   * Creates the dockerode client; no Docker call is made until a method runs.
   *
   * @param config - Docker endpoint, sandbox network, installation id, logger.
   * @throws Error when `dockerHost` is invalid or `instanceId` / `network`
   *   / `restrictedNetwork` is empty.
   */
  constructor(config: DockerSandboxProviderConfig) {
    if (config.instanceId.trim() === '') {
      throw new Error('DockerSandboxProvider: instanceId must not be empty');
    }
    if (config.network.trim() === '') {
      throw new Error('DockerSandboxProvider: network must not be empty');
    }
    if (config.restrictedNetwork?.trim() === '') {
      throw new Error('DockerSandboxProvider: restrictedNetwork must not be empty');
    }
    this.requestTimeoutMs = config.requestTimeoutMs ?? 15_000;
    this.endpoint = parseDockerHost(config.dockerHost);
    this.docker = new Docker(this.endpoint);
    this.network = config.network;
    this.restrictedNetwork = config.restrictedNetwork ?? null;
    this.instanceId = config.instanceId;
    this.logger = config.logger;
  }

  /**
   * Checks that the Docker endpoint (or the socket proxy) answers.
   *
   * @throws DockerSandboxError when Docker cannot be reached.
   */
  async ping(): Promise<void> {
    try {
      // dockerode 5 accepts abortSignal here, although its declaration omits it.
      await this.request((abortSignal) =>
        (this.docker.ping as (options: { abortSignal: AbortSignal }) => Promise<unknown>)({
          abortSignal,
        }),
      );
    } catch (error) {
      throw wrapError('ping', '-', error, []);
    }
  }

  /**
   * Checks that the daemon can enforce sandbox isolation and resource limits.
   * @param profile - Profile whose prerequisites the daemon must meet.
   * @param signal - Cancellation signal when checking from a provision attempt.
   * @throws DockerSandboxError when the proxy or daemon lacks a prerequisite.
   */
  async checkPrerequisites(profile: SandboxProfile, signal?: AbortSignal): Promise<void> {
    let info: DockerPrerequisites;
    try {
      // dockerode 5 accepts abortSignal here, although its declaration omits it.
      const readInfo = this.docker.info.bind(this.docker) as (options: {
        abortSignal: AbortSignal;
      }) => Promise<DockerPrerequisites>;
      info = await this.request((abortSignal) => readInfo({ abortSignal }), signal);
    } catch (error) {
      signal?.throwIfAborted();
      throw new DockerSandboxError(
        'ping',
        '-',
        'cannot read Docker /info; check the daemon socket, proxy permissions and allowlist',
        statusCodeOf(error),
      );
    }
    const options = info.SecurityOptions ?? [];
    if (
      options.includes('name=rootless') &&
      (info.CgroupVersion !== '2' || info.CgroupDriver !== 'systemd')
    ) {
      throw new DockerSandboxError(
        'ping',
        '-',
        'rootless Docker requires cgroup v2 with the systemd driver to enforce sandbox limits',
        null,
      );
    }
    if (!info.CpuCfsQuota || !info.MemoryLimit || !info.SwapLimit || !info.PidsLimit) {
      throw new DockerSandboxError(
        'ping',
        '-',
        'Docker cannot enforce CPU, memory, swap or PID limits; for rootless Docker, delegate the cpu, memory and pids controllers to the user service',
        null,
      );
    }
    if (
      profile === 'hardened' &&
      !options.some((option) => option === 'name=seccomp' || option.startsWith('name=seccomp,'))
    ) {
      throw new DockerSandboxError(
        'ping',
        '-',
        'hardened sandboxes require Docker seccomp support',
        null,
      );
    }
  }

  /**
   * Pulls an allowlisted project reference and verifies its ancestry and runner configuration.
   * @param reference - Docker image reference.
   * @param base - Installed official base image.
   * @param login - Credentials for the selected registry, or null.
   * @param signal - Provision attempt signal.
   * @returns The verified immutable image id.
   */
  async pullImage(
    reference: string,
    base: string,
    login: (SandboxRegistryCredential & { registry: string }) | null,
    signal: AbortSignal,
  ): Promise<string> {
    const official = await this.officialImage(base, signal);
    const refusal = `Could not pull sandbox image ${reference}. Check the reference and registry login.`;
    try {
      await this.request(
        async (abortSignal) => {
          const digest = reference.indexOf('@');
          const colon = reference.lastIndexOf(':');
          const separator =
            digest !== -1 ? digest : colon > reference.lastIndexOf('/') ? colon : -1;
          const query = new URLSearchParams({
            fromImage: separator === -1 ? reference : reference.slice(0, separator),
            tag: separator === -1 ? 'latest' : reference.slice(separator + 1),
          });
          const auth =
            login === null
              ? null
              : Buffer.from(
                  JSON.stringify({
                    username: login.username,
                    password: login.password,
                    serveraddress:
                      login.registry === 'docker.io'
                        ? 'https://index.docker.io/v1/'
                        : login.registry,
                  }),
                )
                  .toString('base64')
                  .replaceAll('+', '-')
                  .replaceAll('/', '_');
          // docker-modem logs request headers when its debug namespace is enabled.
          const stream = await new Promise<IncomingMessage>((resolve, reject) => {
            const request = httpRequest(
              {
                host: this.endpoint.host,
                port: this.endpoint.port,
                socketPath: this.endpoint.socketPath,
                method: 'POST',
                path: `/images/create?${query.toString()}`,
                headers: auth === null ? {} : { 'X-Registry-Auth': auth },
                signal: abortSignal,
              },
              resolve,
            );
            request.once('error', reject);
            request.end();
          });
          if (stream.statusCode !== 200) {
            stream.destroy();
            throw new SandboxImageError(refusal);
          }
          await readDockerImageProgress(stream, refusal);
        },
        signal,
        IMAGE_PULL_TIMEOUT_MS,
      );
    } catch (error) {
      if (error instanceof DockerRequestDeadlineError) {
        throw new SandboxImageError(
          `The pull for sandbox image ${reference} stopped at the ${IMAGE_PULL_TIMEOUT_MS / 60_000}-minute limit.`,
        );
      }
      // Docker errors can contain registry-provided text and auth details.
      throw new SandboxImageError(refusal);
    }
    return this.verifiedImage(await this.inspectImage(reference, signal), official, base);
  }

  /**
   * Builds a committed Dockerfile or reuses the project-scoped image for the same context and base.
   * @param spec - Bounded context, resources and output receiver.
   * @param base - Installed official base image.
   * @param signal - Provision attempt signal.
   * @returns The verified immutable image id and whether it was already built.
   */
  async buildImage(
    spec: SandboxImageBuild,
    base: string,
    signal: AbortSignal,
  ): Promise<{ image: string; cached: boolean }> {
    const official = await this.officialImage(base, signal);
    const hash = createHash('sha256')
      .update(`v1\0${this.instanceId}\0${spec.projectId}\0${official.Id}\0${spec.dockerfile}\0`)
      .update(spec.restrictedEgress === true ? 'network:none\0' : '')
      .update(spec.context)
      .digest('hex');
    const tag = `orch-project-sandbox:${hash}`;
    const cached = await this.inspectImage(tag, signal);
    if (cached !== null) {
      return { image: this.verifiedImage(cached, official, base), cached: true };
    }
    const refusal = 'The sandbox Dockerfile build failed. Open the build log in session Info.';
    try {
      await this.request(
        async (abortSignal) => {
          const stream = await this.docker.buildImage(Readable.from([spec.context]), {
            abortSignal,
            t: tag,
            dockerfile: spec.dockerfile,
            version: '1',
            pull: false,
            forcerm: true,
            memory: spec.resources.memoryBytes,
            memswap: spec.resources.memoryBytes,
            cpushares: Math.max(2, Math.round(1024 * spec.resources.cpus)),
            cpuperiod: 1_000_000,
            cpuquota: Math.max(1000, Math.floor(1_000_000 * spec.resources.cpus)),
            ...(spec.restrictedEgress === true ? { networkmode: 'none' } : {}),
            labels: {
              [LABEL_MANAGED]: 'true',
              [LABEL_INSTANCE]: this.instanceId,
              [LABEL_ROLE]: 'project-sandbox-image',
            },
          });
          await readDockerImageProgress(stream, refusal, spec.onOutput);
        },
        signal,
        IMAGE_BUILD_TIMEOUT_MS,
      );
    } catch (error) {
      if (error instanceof DockerRequestDeadlineError) {
        const message = `The sandbox Dockerfile build stopped at the ${IMAGE_BUILD_TIMEOUT_MS / 60_000}-minute limit.`;
        spec.onOutput(`\n${message}\n`);
        throw new SandboxImageError(`${message} Open the build log in session Info.`);
      }
      throw new SandboxImageError(refusal);
    }
    return {
      image: this.verifiedImage(await this.inspectImage(tag, signal), official, base),
      cached: false,
    };
  }

  /**
   * Verifies the image's runner epoch before provisioning, without pulling it.
   *
   * @param reference - Local tag, digest or image ID to inspect.
   * @param agents - Whether this is an agents-based sandbox.
   * @param signal - Cancellation signal of the owning attempt.
   * @param imageName - Reference to show in errors.
   * @returns The verified immutable image ID.
   * @throws SandboxImageError for a missing or incompatible image or invalid metadata.
   * @throws Error if the Docker inspection fails and provisioning may retry.
   */
  async resolveRunnerImage(
    reference: string,
    agents: boolean,
    signal?: AbortSignal,
    imageName = reference,
  ): Promise<string> {
    const image = await this.inspectImage(reference, signal).catch((error: unknown) => {
      // Inspection errors are operational failures here. Keep the provisioning job's retries.
      if (error instanceof SandboxImageError) throw new Error(error.message, { cause: error });
      throw error;
    });
    if (image === null) {
      const command = agents ? '--profile agents up --build' : 'up --build';
      throw new SandboxImageMissingError(
        `The sandbox image ${imageName} is missing. Build it with ${command}, or install the configured image.`,
      );
    }
    if (image.Config?.Labels?.[SANDBOX_RUNNER_EPOCH_LABEL] !== SANDBOX_RUNNER_EPOCH) {
      throw new SandboxImageIncompatibleError(incompatibleSandboxImageMessage(imageName, agents));
    }
    if (!IMAGE_ID.test(image.Id))
      throw new SandboxImageError('Docker returned an invalid image ID');
    return image.Id;
  }

  private async inspectImage(reference: string, signal?: AbortSignal): Promise<ImageInfo | null> {
    try {
      // dockerode's Image.inspect drops abortSignal before dialing.
      return await this.request(
        (abortSignal) =>
          new Promise<ImageInfo>((resolve, reject) => {
            this.docker.modem.dial(
              {
                path: `/images/${reference}/json`,
                method: 'GET',
                abortSignal,
                statusCodes: { 200: true, 404: 'no such image' },
              },
              (error, image) => {
                if (error) reject(error);
                else resolve(image as ImageInfo);
              },
            );
          }),
        signal,
      );
    } catch (error) {
      if (statusCodeOf(error) === 404) return null;
      throw new SandboxImageError('Could not inspect the sandbox image on the Docker host');
    }
  }

  private async officialImage(base: string, signal: AbortSignal): Promise<ImageInfo> {
    const official = await this.inspectImage(base, signal);
    if (
      official === null ||
      !official.RootFS?.Layers?.length ||
      !IMAGE_ID.test(official.Id) ||
      official.Config?.User === undefined
    ) {
      throw new SandboxImageError(
        `The official sandbox base ${base} is unavailable on the Docker host`,
      );
    }
    return official;
  }

  private verifiedImage(image: ImageInfo | null, official: ImageInfo, base: string): string {
    const layers = image?.RootFS?.Layers ?? [];
    if (
      image === null ||
      !IMAGE_ID.test(image.Id) ||
      !official.RootFS?.Layers?.every((layer, index) => layers[index] === layer) ||
      JSON.stringify(image.Config?.Entrypoint) !== JSON.stringify(['node', RUNNER_PATH]) ||
      image.Config?.User !== official.Config?.User ||
      Object.keys(image.Config?.Volumes ?? {}).length !== 0
    ) {
      throw new SandboxImageError(
        `The sandbox image must be built FROM ${base}, retain its runner entrypoint and user, and declare no volumes`,
      );
    }
    return image.Id;
  }

  /**
   * Creates the sandbox volume and container, without starting it.
   *
   * @remarks
   * The volume is created explicitly first so it carries the labels (a volume
   * auto-created by a container mount would not). A fresh named volume copies
   * the image's `/data` content and ownership on first mount. On a name
   * conflict the existing container is returned if its labels show it belongs
   * to this installation and sandbox and its runner token matches the spec
   * when one was supplied.
   *
   * @param spec - Sandbox spec.
   * @param signal - Cancellation signal of the owning attempt.
   * @returns The handle (container and volume names).
   * @throws DockerSandboxError when Docker refuses (unknown image or network,
   * name taken by a resource of another installation, invalid spec…).
   */
  async create(spec: SandboxSpec, signal?: AbortSignal): Promise<SandboxHandle> {
    const { sandboxId } = spec;
    const secrets = Object.values(spec.env);
    validateSandboxId('create', sandboxId);
    validateSpec(spec);
    const hardened = spec.profile === 'hardened';
    // An organization policy can select hardened even on a standard installation.
    if (hardened) await this.checkPrerequisites('hardened', signal);
    const networkMode = spec.restrictedEgress === true ? this.restrictedNetwork : this.network;
    if (networkMode === null) {
      throw new DockerSandboxError('create', sandboxId, 'no restricted network configured', null);
    }
    // Fail closed: never create a restricted sandbox on a network the engine
    // does not isolate.
    if (spec.restrictedEgress === true) await this.checkRestrictedEgress(signal, sandboxId);
    const handle: SandboxHandle = {
      sandboxId,
      providerRef: sandboxContainerName(sandboxId),
      volumeRef: sandboxVolumeName(sandboxId),
    };
    const labels = this.labels(sandboxId);
    if (spec.verifyRunner === true) labels[VERIFY_RUNNER_LABEL] = 'true';

    // Volume: POST /volumes/create returns the existing volume when the name
    // is taken, so verify ownership afterwards rather than trusting it.
    try {
      if (spec.existingVolumeRef === undefined) {
        await this.request(
          (abortSignal) =>
            this.docker.createVolume({
              ...withQueryAndBody<Docker.VolumeCreateOptions>(
                {},
                { Name: handle.volumeRef, Labels: labels },
              ),
              abortSignal,
            }),
          signal,
        );
      } else if (spec.existingVolumeRef !== handle.volumeRef) {
        throw new DockerSandboxError('create', sandboxId, 'unexpected workspace volume', null);
      }
      const volume = await this.request(
        (abortSignal) => this.docker.getVolume(handle.volumeRef).inspect({ abortSignal }),
        signal,
      );
      this.assertOwned('create', sandboxId, 'volume', volume.Labels);
    } catch (error) {
      throw wrapError('create', sandboxId, error, secrets);
    }

    const mounts: Docker.MountConfig = [
      { Type: 'volume', Source: handle.volumeRef, Target: SANDBOX_DATA_DIR },
    ];
    if (spec.agentHome !== undefined) {
      const name = await this.ensureAgentHome(sandboxId, spec.agentHome.accountId, signal, secrets);
      mounts.push({
        Type: 'volume',
        Source: name,
        Target: AGENT_HOME_DIR,
        ...(spec.agentHome.readOnly === true ? { ReadOnly: true } : {}),
      });
    }

    const env = hardened ? { ...spec.env, HOME: '/tmp' } : spec.env;
    const body: Docker.ContainerCreateOptions = {
      Image: spec.image,
      Env: Object.entries(env).map(([key, value]) => `${key}=${value}`),
      ...(hardened ? { User: `${SANDBOX_AGENT_ID}:${SANDBOX_AGENT_ID}` } : {}),
      Labels:
        spec.imageReference === undefined
          ? labels
          : { ...labels, [LABEL_SANDBOX_IMAGE]: spec.imageReference },
      HostConfig: {
        // A restricted sandbox's network is internal: no route out but the
        // egress proxy and the server, its only other members.
        NetworkMode: networkMode,
        CapDrop: ['ALL'],
        ...(hardened
          ? {
              ReadonlyRootfs: true,
              SecurityOpt: ['no-new-privileges', 'seccomp=builtin'],
              Tmpfs: { '/tmp': `rw,nosuid,nodev,mode=1777,size=${HARDENED_TMP_MIB}m` },
            }
          : { CapAdd: [...STANDARD_SANDBOX_CAPABILITIES] }),
        Mounts: mounts,
        Memory: spec.resources.memoryBytes,
        // Memory + swap = memory: no swap, so the OOM killer acts at the limit.
        MemorySwap: spec.resources.memoryBytes,
        NanoCpus: Math.round(spec.resources.cpus * 1e9),
        PidsLimit: spec.resources.pidsLimit,
        // tini as PID 1 reaps zombies left by agents and forwards SIGTERM.
        Init: true,
        // Never restarted by Docker: the server detects exits and OOM kills
        // and records them as session events.
        RestartPolicy: { Name: 'no' },
        LogConfig: { Type: 'json-file', Config: { ...SANDBOX_LOG_OPTIONS } },
        Privileged: false,
        PublishAllPorts: false,
      },
    };
    if (spec.command !== undefined) {
      body.Cmd = [...spec.command];
    }

    try {
      // dockerode serializes every create option into the query string unless
      // `_query` is given. The query string ends up in proxy and daemon logs,
      // so only the name goes there; env values (tokens) stay in the body.
      await this.request(
        (abortSignal) =>
          this.docker.createContainer({
            ...withQueryAndBody<Docker.ContainerCreateOptions>({ name: handle.providerRef }, body),
            abortSignal,
          }),
        signal,
      );
      const image =
        spec.imageReference === undefined || spec.imageReference === spec.image
          ? spec.image
          : `${spec.imageReference}, ID ${spec.image}`;
      this.logger?.log(`Created sandbox container ${handle.providerRef} (image ${image})`);
      return handle;
    } catch (error) {
      if (statusCodeOf(error) !== 409) {
        throw wrapError('create', sandboxId, error, secrets);
      }
    }

    // 409: a container with this name exists. Return it only if it is ours.
    const existing = await this.inspectOwned('create', sandboxId, signal);
    if (existing === null) {
      // Removed between the conflict and the inspect: let the caller retry.
      throw new DockerSandboxError(
        'create',
        sandboxId,
        'container name conflict, but the container disappeared; retry',
        409,
      );
    }
    const runnerToken = spec.env.ORCH_RUNNER_TOKEN;
    if (
      runnerToken !== undefined &&
      !existing.Config.Env.includes(`ORCH_RUNNER_TOKEN=${runnerToken}`)
    ) {
      throw new DockerSandboxError(
        'create',
        sandboxId,
        'container belongs to another provision attempt; retry',
        409,
      );
    }
    if (hardened && existing.HostConfig.ReadonlyRootfs !== true) {
      throw new DockerSandboxError('create', sandboxId, 'existing container is not hardened', 409);
    }
    this.logger?.log(`Sandbox container ${handle.providerRef} already exists, reusing it`);
    return handle;
  }

  /**
   * Starts the sandbox container. No-op when it is already running.
   *
   * @param sandboxId - Sandbox id.
   * @param signal - Cancellation signal of the owning attempt.
   * @throws DockerSandboxError when the container does not exist, belongs to
   * another installation, or cannot start.
   */
  async start(sandboxId: string, signal?: AbortSignal): Promise<void> {
    validateSandboxId('start', sandboxId);
    const existing = await this.inspectOwned('start', sandboxId, signal);
    if (existing === null) {
      throw new DockerSandboxError('start', sandboxId, 'container does not exist', 404);
    }
    if (existing.Config.Labels[VERIFY_RUNNER_LABEL] === 'true' && !existing.State.Running) {
      await this.verifyRunner(sandboxId, signal);
    }
    try {
      await this.request(
        (abortSignal) =>
          this.docker.getContainer(sandboxContainerName(sandboxId)).start({ abortSignal }),
        signal,
      );
      this.logger?.log(`Started sandbox container ${sandboxContainerName(sandboxId)}`);
    } catch (error) {
      if (statusCodeOf(error) === 304) {
        return; // Already started.
      }
      throw wrapError('start', sandboxId, error, []);
    }
  }

  /**
   * Changes Docker's CPU quota and memory (with swap disabled) in place.
   * @param sandboxId - Sandbox to resize.
   * @param limits - CPU cores and memory bytes to assign.
   * @param signal - Cancellation signal of the owning attempt.
   * @returns The applied resize outcome.
   */
  async resize(
    sandboxId: string,
    limits: SandboxComputeLimits,
    signal?: AbortSignal,
  ): Promise<'applied'> {
    validateSandboxId('resize', sandboxId);
    const existing = await this.inspectOwned('resize', sandboxId, signal);
    if (existing?.State.Running !== true)
      throw new SandboxResizeRefused('The sandbox is not running.');
    try {
      await this.request(
        (abortSignal) =>
          this.docker.getContainer(sandboxContainerName(sandboxId)).update({
            NanoCpus: Math.round(limits.cpus * 1e9),
            Memory: limits.memoryBytes,
            MemorySwap: limits.memoryBytes,
            abortSignal,
          }),
        signal,
      );
    } catch (error) {
      const status = statusCodeOf(error);
      if (status !== null && status >= 400 && status < 500) {
        throw new SandboxResizeRefused('Docker refused the live resource change.');
      }
      throw wrapError('resize', sandboxId, error, []);
    }
    return 'applied';
  }

  private async verifyRunner(sandboxId: string, signal?: AbortSignal): Promise<void> {
    try {
      const header = await this.request(async (abortSignal) => {
        const response = (await this.docker
          .getContainer(sandboxContainerName(sandboxId))
          .infoArchive({ path: RUNNER_PATH, abortSignal })) as IncomingMessage;
        response.resume();
        return response.headers['x-docker-container-path-stat'];
      }, signal);
      if (typeof header === 'string') {
        const stat = JSON.parse(Buffer.from(header, 'base64').toString('utf8')) as {
          size?: number;
          mode?: number;
        };
        // Go's os.FileMode reserves its upper bits for special file types.
        if ((stat.size ?? 0) > 0 && stat.mode !== undefined && (stat.mode & 0x8f280000) === 0)
          return;
      }
    } catch {
      // A file missing from the image and a failed verification both refuse startup.
    }
    throw new SandboxImageError(
      `Could not verify the official runner at ${RUNNER_PATH} in the sandbox image`,
    );
  }

  /**
   * Stops the sandbox container: SIGTERM, then SIGKILL after `timeoutSeconds`.
   * No-op when it is absent or already stopped.
   *
   * @param sandboxId - Sandbox id.
   * @param timeoutSeconds - Grace period before Docker kills the container.
   * @param signal - Cancellation signal of the owning attempt.
   * @throws DockerSandboxError when the container belongs to another
   * installation or Docker fails.
   */
  async stop(sandboxId: string, timeoutSeconds: number, signal?: AbortSignal): Promise<void> {
    validateSandboxId('stop', sandboxId);
    const existing = await this.inspectOwned('stop', sandboxId, signal);
    if (existing === null) {
      return;
    }
    try {
      await this.request(
        (abortSignal) =>
          this.docker.getContainer(sandboxContainerName(sandboxId)).stop({
            t: Math.max(0, Math.round(timeoutSeconds)),
            abortSignal,
          }),
        signal,
      );
      this.logger?.log(`Stopped sandbox container ${sandboxContainerName(sandboxId)}`);
    } catch (error) {
      const status = statusCodeOf(error);
      if (status === 304 || status === 404) {
        return; // Already stopped, or removed meanwhile.
      }
      throw wrapError('stop', sandboxId, error, []);
    }
  }

  /**
   * Returns the observed state of the sandbox container.
   *
   * @param sandboxId - Sandbox id.
   * @returns The state; `missing` when the container does not exist.
   * @throws DockerSandboxError when the container belongs to another
   * installation or Docker fails.
   */
  async inspect(sandboxId: string): Promise<SandboxState> {
    validateSandboxId('inspect', sandboxId);
    const info = await this.inspectOwned('inspect', sandboxId);
    if (info !== null) return mapContainerState(info.State);
    try {
      await this.request((abortSignal) =>
        this.docker.getVolume(sandboxVolumeName(sandboxId)).inspect({ abortSignal }),
      );
      return { ...MISSING_STATE };
    } catch (error) {
      if (statusCodeOf(error) !== 404) throw wrapError('inspect', sandboxId, error, []);
      return { ...MISSING_STATE, volumeMissing: true };
    }
  }

  /**
   * Looks up the live endpoint on the sandbox networks.
   *
   * @remarks
   * Both networks count, so a sandbox created before the egress mode
   * changed keeps its runner until it is provisioned again (then on the
   * current mode's network).
   *
   * @param sandboxId - Sandbox id, checked against the container labels.
   * @param token - Provisioned token, checked to distinguish containers reusing the name.
   * @returns The assigned IPv4 and IPv6 addresses, when available.
   * @throws DockerSandboxError if inspection fails or the container has foreign labels.
   */
  async runnerAddresses(sandboxId: string, token: string): Promise<string[]> {
    validateSandboxId('inspect', sandboxId);
    const info = await this.inspectOwned('inspect', sandboxId);
    if (
      info?.State.Status !== 'running' ||
      !info.Config.Env.includes(`ORCH_RUNNER_TOKEN=${token}`)
    ) {
      return [];
    }
    return this.sandboxNetworks().flatMap((name) => {
      const network = info.NetworkSettings.Networks[name];
      return network === undefined
        ? []
        : [network.IPAddress, network.GlobalIPv6Address].filter(Boolean);
    });
  }

  /**
   * Checks the restricted network before a sandbox is created on it.
   *
   * @remarks
   * `GET /networks/{name}` (read-only, allowed by the socket proxy). The
   * network must exist, carry this installation's labels (`orch.managed`,
   * `orch.instance`), be internal (no route out), and have no gateway
   * address in its IPAM configuration: with the isolated gateway mode the
   * bridge has no address of the Docker host, which a host service listening
   * on every address would otherwise answer. An engine that rejects the mode
   * never creates the network; one that ignores it leaves a gateway, refused
   * here. This checks the property itself, whatever the engine's version.
   *
   * @param signal - Cancellation signal of the owning attempt.
   * @param sandboxId - Sandbox being created, for errors; `-` when checked on its own.
   * @throws DockerSandboxError naming what is wrong, or when Docker fails.
   */
  async checkRestrictedEgress(signal?: AbortSignal, sandboxId = '-'): Promise<void> {
    const name = this.restrictedNetwork;
    if (name === null) {
      throw new DockerSandboxError('create', sandboxId, 'no restricted network configured', null);
    }
    let network: Docker.NetworkInspectInfo;
    try {
      network = await this.request(
        (abortSignal) =>
          (
            this.docker.getNetwork(name).inspect as (options: {
              abortSignal: AbortSignal;
            }) => Promise<Docker.NetworkInspectInfo>
          )({ abortSignal }),
        signal,
      );
    } catch (error) {
      throw wrapError('create', sandboxId, error, []);
    }
    const refuse = (detail: string): never => {
      throw new DockerSandboxError(
        'create',
        sandboxId,
        `restricted network ${name} ${detail}; restricted sandboxes are not created (docs/docker.md, "Network egress")`,
        409,
      );
    };
    const labels = network.Labels ?? {};
    if (labels[LABEL_MANAGED] !== 'true' || labels[LABEL_INSTANCE] !== this.instanceId) {
      refuse('is not managed by this installation');
    }
    if (!network.Internal) refuse('is not internal');
    const gateways = (network.IPAM?.Config ?? [])
      .map((config) => config.Gateway ?? '')
      .filter((gateway) => gateway !== '');
    if (gateways.length > 0) {
      refuse(
        `gives its bridge an address of the Docker host (${gateways.join(', ')}): the engine does not enforce the isolated gateway mode`,
      );
    }
  }

  /**
   * Finds the running sandbox at an address on the restricted network.
   *
   * @remarks
   * One `GET /containers/json` filtered on this installation's labels: the
   * list carries each container's state and network addresses. Docker
   * hands a released address to a later container, so the answer is only
   * as fresh as this call.
   *
   * @param address - IP address of the egress proxy's client.
   * @returns The sandbox id, or null when no running sandbox of this
   *   installation has the address (or no restricted network is configured).
   * @throws DockerSandboxError when Docker fails.
   */
  async sandboxAt(address: string): Promise<string | null> {
    if (this.restrictedNetwork === null) return null;
    const wanted = normalizeAddress(address);
    let containers: Docker.ContainerInfo[];
    try {
      containers = await this.request((abortSignal) =>
        this.docker.listContainers({
          filters: {
            label: [`${LABEL_MANAGED}=true`, `${LABEL_INSTANCE}=${this.instanceId}`],
            status: ['running'],
          },
          abortSignal,
        }),
      );
    } catch (error) {
      throw wrapError('list', '*', error, []);
    }
    for (const container of containers) {
      const sandboxId = container.Labels[LABEL_SANDBOX_ID];
      const network = container.NetworkSettings.Networks[this.restrictedNetwork];
      if (
        sandboxId !== undefined &&
        SANDBOX_ID_PATTERN.test(sandboxId) &&
        container.State === 'running' &&
        network !== undefined &&
        [network.IPAddress, network.GlobalIPv6Address].some(
          (candidate) => candidate !== '' && normalizeAddress(candidate) === wanted,
        )
      ) {
        return sandboxId;
      }
    }
    return null;
  }

  /**
   * The networks a sandbox of this installation can be on.
   *
   * @returns The open network, then the restricted one when configured.
   */
  private sandboxNetworks(): string[] {
    return this.restrictedNetwork === null
      ? [this.network]
      : [this.network, this.restrictedNetwork];
  }

  /**
   * Force-removes the sandbox container and, when asked, its volume. Parts
   * that do not exist are skipped.
   *
   * @param sandboxId - Sandbox id.
   * @param options - `removeVolume`: also delete the volume (the workspace).
   * @param signal - Cancellation signal of the owning attempt.
   * @throws DockerSandboxError when a resource belongs to another installation
   * or Docker fails.
   */
  async remove(
    sandboxId: string,
    options: { removeVolume: boolean },
    signal?: AbortSignal,
  ): Promise<void> {
    validateSandboxId('remove', sandboxId);
    const existing = await this.inspectOwned('remove', sandboxId, signal);
    if (existing !== null) {
      try {
        await this.request((abortSignal) => {
          const remove = { force: true, abortSignal };
          return this.docker.getContainer(sandboxContainerName(sandboxId)).remove(remove);
        }, signal);
        this.logger?.log(`Removed sandbox container ${sandboxContainerName(sandboxId)}`);
      } catch (error) {
        if (statusCodeOf(error) !== 404) {
          throw wrapError('remove', sandboxId, error, []);
        }
      }
    }
    if (!options.removeVolume) {
      return;
    }
    const volume = this.docker.getVolume(sandboxVolumeName(sandboxId));
    try {
      const info = await this.request((abortSignal) => volume.inspect({ abortSignal }), signal);
      this.assertOwned('remove', sandboxId, 'volume', info.Labels);
      await this.request((abortSignal) => volume.remove({ abortSignal }), signal);
      this.logger?.log(`Removed sandbox volume ${sandboxVolumeName(sandboxId)}`);
    } catch (error) {
      if (statusCodeOf(error) !== 404) {
        throw wrapError('remove', sandboxId, error, []);
      }
    }
  }

  /**
   * Lists every sandbox container of this installation, running or not.
   *
   * @remarks
   * Filters on `orch.managed=true` and `orch.instance=<instanceId>`, then
   * inspects each container for its exit code and OOM flag (the list endpoint
   * does not return them). Containers removed in between are skipped.
   *
   * @returns The sandboxes found.
   * @throws DockerSandboxError when Docker fails.
   */
  async list(): Promise<ListedSandbox[]> {
    let containers: Docker.ContainerInfo[];
    try {
      containers = await this.request((abortSignal) =>
        this.docker.listContainers({
          all: true,
          filters: { label: [`${LABEL_MANAGED}=true`, `${LABEL_INSTANCE}=${this.instanceId}`] },
          abortSignal,
        }),
      );
    } catch (error) {
      throw wrapError('list', '*', error, []);
    }
    const result: ListedSandbox[] = [];
    for (const container of containers) {
      const sandboxId = container.Labels[LABEL_SANDBOX_ID];
      if (sandboxId === undefined || !SANDBOX_ID_PATTERN.test(sandboxId)) {
        this.logger?.warn(`Ignoring managed container ${container.Id} without a valid sandbox id`);
        continue;
      }
      const info = await this.inspectOwned('list', sandboxId);
      if (info === null) {
        continue;
      }
      result.push({
        sandboxId,
        providerRef: sandboxContainerName(sandboxId),
        state: mapContainerState(info.State),
      });
    }
    return result;
  }

  /**
   * Removes the credential volume of an agent account. No-op when absent.
   *
   * @param accountId - Agent account id.
   * @param signal - Cancellation signal of the caller.
   * @throws DockerSandboxError (409) while a container still uses it, or when
   *   it belongs to another installation.
   */
  async removeAgentHome(accountId: string, signal?: AbortSignal): Promise<void> {
    validateSandboxId('remove-agent-home', accountId);
    const name = agentHomeVolumeName(accountId);
    const volume = this.docker.getVolume(name);
    try {
      const info = await this.request((abortSignal) => volume.inspect({ abortSignal }), signal);
      this.assertAgentHomeOwned('remove-agent-home', accountId, info.Labels);
      await this.request((abortSignal) => volume.remove({ abortSignal }), signal);
      this.logger?.log(`Removed agent credential volume ${name}`);
    } catch (error) {
      if (statusCodeOf(error) !== 404) throw wrapError('remove-agent-home', accountId, error, []);
    }
  }

  /**
   * Creates an agent account's credential volume when missing, and checks
   * that the one under that name is this installation's.
   *
   * @param sandboxId - The sandbox that mounts it, for errors.
   * @param accountId - Agent account id.
   * @param signal - Cancellation signal of the owning attempt.
   * @param secrets - Values to redact from errors.
   * @returns The volume name.
   * @throws DockerSandboxError when Docker refuses or the volume is not ours.
   */
  private async ensureAgentHome(
    sandboxId: string,
    accountId: string,
    signal: AbortSignal | undefined,
    secrets: readonly string[],
  ): Promise<string> {
    if (!SANDBOX_ID_PATTERN.test(accountId)) {
      throw new DockerSandboxError('create', sandboxId, 'agent account id must be a UUID', null);
    }
    const name = agentHomeVolumeName(accountId);
    try {
      await this.request(
        (abortSignal) =>
          this.docker.createVolume({
            ...withQueryAndBody<Docker.VolumeCreateOptions>(
              {},
              {
                Name: name,
                Labels: {
                  [LABEL_MANAGED]: 'true',
                  [LABEL_INSTANCE]: this.instanceId,
                  [LABEL_ROLE]: 'agent-home',
                  [LABEL_AGENT_ACCOUNT_ID]: accountId,
                },
              },
            ),
            abortSignal,
          }),
        signal,
      );
      const volume = await this.request(
        (abortSignal) => this.docker.getVolume(name).inspect({ abortSignal }),
        signal,
      );
      this.assertAgentHomeOwned('create', accountId, volume.Labels);
    } catch (error) {
      throw wrapError('create', sandboxId, error, secrets);
    }
    return name;
  }

  /**
   * Throws unless the labels mark the volume as this installation's
   * credential volume of that account.
   *
   * @param operation - Operation name, for errors.
   * @param accountId - Agent account id.
   * @param labels - Labels of the volume.
   * @throws DockerSandboxError (status 409) when a label does not match.
   */
  private assertAgentHomeOwned(
    operation: string,
    accountId: string,
    labels: Record<string, string> | null | undefined,
  ): void {
    const actual = labels ?? {};
    const ok =
      actual[LABEL_MANAGED] === 'true' &&
      actual[LABEL_INSTANCE] === this.instanceId &&
      actual[LABEL_AGENT_ACCOUNT_ID] === accountId;
    if (!ok) {
      throw new DockerSandboxError(
        operation,
        accountId,
        `the volume ${agentHomeVolumeName(accountId)} is not managed by this installation (labels ${LABEL_MANAGED}, ${LABEL_INSTANCE}, ${LABEL_AGENT_ACCOUNT_ID} do not match); refusing to touch it`,
        409,
      );
    }
  }

  /**
   * Labels of every resource of a sandbox.
   *
   * @param sandboxId - Sandbox id.
   * @returns The labels.
   */
  private labels(sandboxId: string): Record<string, string> {
    return {
      [LABEL_MANAGED]: 'true',
      [LABEL_INSTANCE]: this.instanceId,
      [LABEL_SANDBOX_ID]: sandboxId,
      [LABEL_ROLE]: 'sandbox',
    };
  }

  /**
   * Inspects the sandbox container and checks it is ours.
   *
   * @param operation - Operation name, for errors.
   * @param sandboxId - Sandbox id.
   * @param signal - Cancellation signal of the owning attempt.
   * @returns The inspect response, or null when the container does not exist.
   * @throws DockerSandboxError when it belongs to someone else or Docker fails.
   */
  private async inspectOwned(
    operation: string,
    sandboxId: string,
    signal?: AbortSignal,
  ): Promise<Docker.ContainerInspectInfo | null> {
    let info: Docker.ContainerInspectInfo;
    try {
      info = await this.request(
        (abortSignal) =>
          this.docker.getContainer(sandboxContainerName(sandboxId)).inspect({ abortSignal }),
        signal,
      );
    } catch (error) {
      if (statusCodeOf(error) === 404) {
        return null;
      }
      throw wrapError(operation, sandboxId, error, []);
    }
    this.assertOwned(operation, sandboxId, 'container', info.Config.Labels);
    return info;
  }

  private async request<T>(
    send: (signal: AbortSignal) => Promise<T>,
    attempt?: AbortSignal,
    timeoutMs = this.requestTimeoutMs,
  ): Promise<T> {
    const deadline = AbortSignal.timeout(timeoutMs);
    const signal = attempt === undefined ? deadline : AbortSignal.any([attempt, deadline]);
    signal.throwIfAborted();
    let onAbort!: () => void;
    const aborted = new Promise<never>((_resolve, reject) => {
      onAbort = () => {
        reject(
          deadline.aborted
            ? new DockerRequestDeadlineError()
            : new Error('Docker request cancelled'),
        );
      };
      signal.addEventListener('abort', onAbort, { once: true });
    });
    try {
      // The signal closes the HTTP connection. The race also bounds the
      // callback if docker-modem loses a mid-response socket error.
      return await Promise.race([aborted, send(signal)]);
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }

  /**
   * Throws unless the labels mark the resource as this installation's sandbox.
   *
   * @param operation - Operation name, for errors.
   * @param sandboxId - Sandbox id.
   * @param kind - Resource kind, for errors.
   * @param labels - Labels of the resource.
   * @throws DockerSandboxError (status 409) when a label does not match.
   */
  private assertOwned(
    operation: string,
    sandboxId: string,
    kind: 'container' | 'volume',
    labels: Record<string, string> | null | undefined,
  ): void {
    const actual = labels ?? {};
    const ok =
      actual[LABEL_MANAGED] === 'true' &&
      actual[LABEL_INSTANCE] === this.instanceId &&
      actual[LABEL_SANDBOX_ID] === sandboxId;
    if (!ok) {
      throw new DockerSandboxError(
        operation,
        sandboxId,
        `the ${kind} with this name is not managed by this installation (labels ${LABEL_MANAGED}, ${LABEL_INSTANCE}, ${LABEL_SANDBOX_ID} do not match); refusing to touch it`,
        409,
      );
    }
  }
}

/**
 * Gives dockerode explicit query-string and body objects.
 *
 * @remarks
 * docker-modem builds the query string from `_query` when present, otherwise
 * from every option, and the JSON body from `_body` when present. The typings
 * do not declare these keys, hence this helper.
 *
 * @param query - Query-string parameters (never secrets).
 * @param body - JSON body.
 * @returns Options to pass to the dockerode method.
 */
function withQueryAndBody<T extends object>(query: Record<string, string>, body: T): T {
  const options: T & { _query: Record<string, string>; _body: T } = {
    ...body,
    _query: query,
    _body: body,
  };
  return options;
}

/**
 * Returns the HTTP status of a dockerode error, if it has one.
 *
 * @param error - Anything thrown.
 * @returns The status, or null.
 */
function statusCodeOf(error: unknown): number | null {
  if (typeof error === 'object' && error !== null && 'statusCode' in error) {
    const { statusCode } = error;
    return typeof statusCode === 'number' ? statusCode : null;
  }
  return null;
}

/**
 * Wraps any error into a {@link DockerSandboxError}, redacting secrets.
 *
 * @param operation - Operation name.
 * @param sandboxId - Sandbox id.
 * @param error - Anything thrown.
 * @param secrets - Values that must not appear in the message (env values).
 * @returns The wrapped error (or `error` itself if already wrapped).
 */
function wrapError(
  operation: string,
  sandboxId: string,
  error: unknown,
  secrets: readonly string[],
): DockerSandboxError {
  if (error instanceof DockerSandboxError) {
    return error;
  }
  let detail = error instanceof Error ? error.message : String(error);
  const code =
    typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
      ? error.code
      : null;
  if (code !== null && !detail.includes(code)) {
    detail = `${code}: ${detail}`;
  }
  return new DockerSandboxError(
    operation,
    sandboxId,
    redact(detail.trim(), secrets),
    statusCodeOf(error),
  );
}

/**
 * Normalizes an IP address for comparison: lowercase, and an IPv4-mapped
 * IPv6 address (`::ffff:a.b.c.d`, how a dual-stack listener reports an
 * IPv4 peer) as its IPv4 address.
 *
 * @param address - An IP address.
 * @returns The comparable form.
 */
function normalizeAddress(address: string): string {
  const lower = address.toLowerCase();
  return lower.startsWith('::ffff:') && lower.includes('.') ? lower.slice(7) : lower;
}

/**
 * Replaces every occurrence of a secret in a message.
 *
 * @remarks
 * Values shorter than 4 characters are not redacted: they cannot be secrets,
 * and replacing them would garble the message (for example `1`).
 *
 * @param message - Message to clean.
 * @param secrets - Values to remove.
 * @returns The redacted message.
 */
function redact(message: string, secrets: readonly string[]): string {
  let result = message;
  for (const secret of secrets) {
    if (secret.length >= 4) {
      result = result.split(secret).join('[redacted]');
    }
  }
  return result;
}

/**
 * Converts a Docker timestamp to ISO 8601, or null for Docker's zero time.
 *
 * @param value - Docker timestamp.
 * @returns The timestamp, or null.
 */
function dockerTime(value: string | undefined): string | null {
  if (value === undefined || value === '' || value.startsWith(DOCKER_ZERO_TIME_PREFIX)) {
    return null;
  }
  return value;
}

/**
 * Throws unless the sandbox id is a UUID.
 *
 * @param operation - Operation name, for errors.
 * @param sandboxId - Value to check.
 * @throws DockerSandboxError when it is not.
 */
function validateSandboxId(operation: string, sandboxId: string): void {
  if (!SANDBOX_ID_PATTERN.test(sandboxId)) {
    throw new DockerSandboxError(
      operation,
      JSON.stringify(sandboxId).slice(0, 80),
      'sandbox id must be a UUID',
      null,
    );
  }
}

/**
 * Validates a spec before anything is created. Messages name env keys, never
 * their values.
 *
 * @param spec - Spec to check.
 * @throws DockerSandboxError when the spec is invalid.
 */
function validateSpec(spec: SandboxSpec): void {
  const fail = (detail: string): never => {
    throw new DockerSandboxError('create', spec.sandboxId, detail, null);
  };
  if (spec.image.trim() === '') {
    fail('image must not be empty');
  }
  for (const key of Object.keys(spec.env)) {
    if (!ENV_NAME_PATTERN.test(key)) {
      fail(`invalid environment variable name ${JSON.stringify(key)}`);
    }
  }
  const { cpus, memoryBytes, pidsLimit } = spec.resources;
  if (!Number.isFinite(cpus) || cpus <= 0) {
    fail('resources.cpus must be a positive number');
  }
  if (!Number.isSafeInteger(memoryBytes) || memoryBytes <= 0) {
    fail('resources.memoryBytes must be a positive integer');
  }
  if (!Number.isSafeInteger(pidsLimit) || pidsLimit <= 0) {
    fail('resources.pidsLimit must be a positive integer');
  }
  if (spec.command?.length === 0) {
    fail('command must not be empty when given');
  }
}
