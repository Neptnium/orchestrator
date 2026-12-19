import { SandboxResizeRefused } from './sandbox-provider.js';
import { isIP } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  AGENT_HOME_DIR,
  AGENT_HOME_VOLUME_PREFIX,
  LABEL_PREFIX,
  SANDBOX_CONTAINER_PREFIX,
  type SandboxComputeLimits,
} from '@app/protocol';
import {
  ApiException,
  CoreV1Api,
  KubeConfig,
  NetworkingV1Api,
  Observable,
  PatchStrategy,
  type ConfigurationOptions,
  type V1NetworkPolicy,
  type V1ObjectMeta,
  type V1Pod,
  type V1PersistentVolumeClaim,
} from '@kubernetes/client-node';
import {
  HARDENED_TMP_MIB,
  SANDBOX_AGENT_ID,
  STANDARD_SANDBOX_CAPABILITIES,
  type ListedSandbox,
  type SandboxHandle,
  type SandboxProvider,
  type SandboxProviderLocation,
  type SandboxSpec,
  type SandboxState,
} from './sandbox-provider.js';
import {
  LABEL_INSTANCE,
  LABEL_MANAGED,
  LABEL_ROLE,
  LABEL_SANDBOX_ID,
  SANDBOX_DATA_DIR,
  SANDBOX_ID_PATTERN,
} from './sandbox-resources.js';

/** Settings for the namespace-scoped Kubernetes sandbox provider. */
export interface KubernetesSandboxConfig {
  /** Namespace in which sandboxes and their storage and policies are created. */
  namespace: string;
  /** Explicit kubeconfig path. If absent, use the server Pod's service account. */
  kubeconfigPath: string | undefined;
  /** Installation label shared by the server Pod and its sandbox resources. */
  instanceId: string;
  /** Namespace of the server Pod that receives runner traffic. */
  serverNamespace: string;
  /** TCP port of the runner listener on the server Pod, used by the sandbox NetworkPolicy. */
  serverPort: number;
  /** Requested capacity of each workspace PVC in MiB. */
  volumeMiB: number;
  /** Whether the storage provisioner guarantees the requested claim quota. */
  volumeQuotaEnforced?: boolean;
  /** Request a pod user namespace on clusters with runtime and storage support. */
  userNamespaces?: boolean;
  /** Actual kubelet podPidsLimit on every node eligible to run a sandbox. */
  podPidsLimit?: number | undefined;
  /** StorageClass to request. If absent, the cluster chooses its default class. */
  storageClass: string | undefined;
  /** Optional CIDR destinations for additional TCP egress from sandboxes. */
  egressCidrs: readonly string[];
  /** Deadline for each API request in milliseconds. Defaults to 15 seconds. */
  requestTimeoutMs?: number;
}

const RUNNER = 'runner';
const START_GATE = `${LABEL_PREFIX}start`;
const DATA_VOLUME = 'sandbox-data';
const AGENT_HOME_VOLUME = 'agent-home';
const LABEL_AGENT_ACCOUNT_ID = `${LABEL_PREFIX}agent-account.id`;
const NAMESPACE_LABEL = 'kubernetes.io/metadata.name';
const RUNNER_TOKEN_ENV = 'ORCH_RUNNER_TOKEN';
const EMPTY_STATE = {
  exitCode: null,
  oomKilled: false,
  error: null,
  startedAt: null,
  finishedAt: null,
} satisfies Omit<SandboxState, 'status'>;

// Quantity strings returned for byte requests can be canonicalized to binary or
// decimal SI. Unknown formats must never be treated as smaller than the cap.
function storageBytes(quantity: string | undefined): number {
  const match = /^(\d+)([EPTGMK]i|[EPTGMk])?$/.exec(quantity ?? '');
  if (match === null) return Infinity;
  const suffix = match[2];
  if (suffix === undefined) return Number(match[1]);
  const exponent = 'KMGTPE'.indexOf(suffix[0]?.toUpperCase() ?? '') + 1;
  return Number(match[1]) * (suffix.endsWith('i') ? 1024 : 1000) ** exponent;
}

type Resource = { metadata?: V1ObjectMeta };
type Operation =
  'create' | 'start' | 'stop' | 'inspect' | 'remove' | 'list' | 'remove-agent-home' | 'resize';

/** Why a restricted sandbox is refused on Kubernetes (an egress proxy and network policy are follow-ups). */
const RESTRICTED_EGRESS_UNSUPPORTED =
  'restricted egress requires Docker (not built for Kubernetes yet)';

class KubernetesSandboxError extends Error {
  constructor(
    operation: Operation,
    resource: string,
    message: string,
    readonly statusCode: number | null = null,
  ) {
    super(`Kubernetes sandbox ${operation} failed for ${resource}: ${message}`);
  }
}

/**
 * Manages one Kubernetes Pod, PVC and NetworkPolicy per sandbox in a namespace.
 * The Pod is created gated and its runner connects only after the gate is removed.
 */
export class KubernetesSandboxProvider implements SandboxProvider {
  /** Provider name stored in the sandbox row. */
  readonly name = 'kubernetes';

  /**
   * Describes the namespace sandboxes run in.
   * @returns The namespace and its label.
   */
  location(): SandboxProviderLocation {
    return { host: this.config.namespace, label: `Kubernetes · ${this.config.namespace}` };
  }

  /**
   * Lists at most one of this installation's Pods: a single request the
   * provider's role already allows, aborted with the caller's signal.
   * @param signal - The caller's deadline.
   * @throws Error when the API does not answer in time or refuses.
   */
  async probe(signal: AbortSignal): Promise<void> {
    await this.request(
      'list',
      this.config.namespace,
      (options) =>
        this.core.listNamespacedPod(
          {
            namespace: this.config.namespace,
            labelSelector: `${LABEL_MANAGED}=true,${LABEL_INSTANCE}=${this.config.instanceId},${LABEL_ROLE}=sandbox`,
            limit: 1,
          },
          options,
        ),
      signal,
    );
  }

  private readonly core: CoreV1Api;
  private readonly networking: NetworkingV1Api;
  private readonly requestTimeoutMs: number;

  /**
   * Builds a client from explicit kubeconfig or in-cluster configuration.
   * @param config - Namespace, storage and networking settings.
   * @throws Error if the selected Kubernetes configuration cannot be loaded.
   */
  constructor(private readonly config: KubernetesSandboxConfig) {
    this.requestTimeoutMs = config.requestTimeoutMs ?? 15_000;
    const kube = new KubeConfig();
    try {
      if (config.kubeconfigPath !== undefined) {
        kube.loadFromFile(config.kubeconfigPath);
      } else {
        if (!process.env.KUBERNETES_SERVICE_HOST || !process.env.KUBERNETES_SERVICE_PORT) {
          throw new Error('in-cluster configuration unavailable');
        }
        kube.loadFromCluster();
      }
      this.core = kube.makeApiClient(CoreV1Api);
      this.networking = kube.makeApiClient(NetworkingV1Api);
    } catch {
      throw new Error(
        'Cannot configure the Kubernetes sandbox provider. Set ORCH_KUBERNETES_KUBECONFIG or run the server with an in-cluster service account.',
      );
    }
  }

  /**
   * Creates the claim, policy and unscheduled Pod, reusing owned resources on retry.
   * @param spec - Image, runner environment and resource caps.
   * @param signal - Cancellation signal of the owning attempt.
   * @returns The names of the Pod and claim.
   * @throws Error if the spec requires restricted egress, or
   *   resources cannot be created or reused.
   */
  async create(spec: SandboxSpec, signal?: AbortSignal): Promise<SandboxHandle> {
    const { sandboxId } = spec;
    if (spec.restrictedEgress === true) {
      // Fail closed: no egress proxy or isolated network exists here yet.
      throw new KubernetesSandboxError('create', sandboxId, RESTRICTED_EGRESS_UNSUPPORTED);
    }
    if (
      spec.profile === 'hardened' &&
      (this.config.podPidsLimit === undefined ||
        this.config.podPidsLimit > spec.resources.pidsLimit)
    ) {
      throw new KubernetesSandboxError(
        'create',
        sandboxId,
        `hardened sandboxes require ORCH_KUBERNETES_POD_PIDS_LIMIT to declare a kubelet podPidsLimit of at most ${String(spec.resources.pidsLimit)}`,
      );
    }
    const diskBytes = spec.resources.diskBytes;
    if (diskBytes !== undefined && this.config.volumeQuotaEnforced !== true) {
      throw new KubernetesSandboxError(
        'create',
        sandboxId,
        'disk policy requires a quota-enforcing storage class',
      );
    }
    const pod = this.address('create', sandboxId);
    const pvc = { ...pod, name: `${pod.name}-data` };
    const labels = this.labels(sandboxId);
    const existing = await this.readPod('create', sandboxId, signal);
    this.assertAttempt(existing, spec);

    let claim: V1PersistentVolumeClaim;
    if (spec.existingVolumeRef === undefined) {
      claim = await this.ensure(
        sandboxId,
        'persistent volume claim',
        (options) =>
          this.core.createNamespacedPersistentVolumeClaim(
            {
              namespace: pvc.namespace,
              body: {
                metadata: { name: pvc.name, labels },
                spec: {
                  accessModes: ['ReadWriteOnce'],
                  storageClassName: this.config.storageClass,
                  resources: {
                    requests: {
                      storage:
                        diskBytes === undefined
                          ? `${String(this.config.volumeMiB)}Mi`
                          : String(diskBytes),
                    },
                  },
                },
              },
            },
            options,
          ),
        (options) => this.core.readNamespacedPersistentVolumeClaim(pvc, options),
        signal,
      );
    } else {
      if (spec.existingVolumeRef !== pvc.name) {
        throw new KubernetesSandboxError('create', sandboxId, 'unexpected workspace claim');
      }
      claim = await this.request(
        'create',
        sandboxId,
        (options) => this.core.readNamespacedPersistentVolumeClaim(pvc, options),
        signal,
      );
      this.assertOwned('create', sandboxId, 'persistent volume claim', claim);
      this.assertActive('create', sandboxId, claim);
    }
    if (
      diskBytes !== undefined &&
      (storageBytes(claim.spec?.resources?.requests?.['storage']) > diskBytes ||
        (claim.status?.capacity?.['storage'] !== undefined &&
          storageBytes(claim.status.capacity['storage']) > diskBytes))
    ) {
      throw new KubernetesSandboxError(
        'create',
        sandboxId,
        'workspace claim is above the disk policy limit',
      );
    }
    const agentHomeClaim =
      spec.agentHome === undefined
        ? undefined
        : await this.ensureAgentHome(spec.agentHome.accountId, signal);
    await this.ensure(
      sandboxId,
      'network policy',
      (options) =>
        this.networking.createNamespacedNetworkPolicy(
          { namespace: pod.namespace, body: this.policy(pod.name, labels) },
          options,
        ),
      (options) => this.networking.readNamespacedNetworkPolicy(pod, options),
      signal,
    );

    if (existing === null) {
      const created = await this.ensure(
        sandboxId,
        'pod',
        (options) =>
          this.core.createNamespacedPod(
            {
              namespace: pod.namespace,
              body: this.pod(spec, pod.name, pvc.name, labels, agentHomeClaim),
            },
            options,
          ),
        (options) => this.core.readNamespacedPod(pod, options),
        signal,
      );
      this.assertAttempt(created, spec);
    }
    return { sandboxId, providerRef: pod.name, volumeRef: pvc.name };
  }

  /**
   * Removes this provider's gate to allow the Pod to schedule.
   * @param sandboxId - Sandbox id.
   * @param signal - Cancellation signal of the owning attempt.
   * @throws Error if the Pod is absent, foreign, terminating or the patch fails.
   */
  async start(sandboxId: string, signal?: AbortSignal): Promise<void> {
    const pod = await this.readPod('start', sandboxId, signal);
    if (pod === null) throw new KubernetesSandboxError('start', sandboxId, 'pod is missing', 404);
    this.assertActive('start', sandboxId, pod);
    const index = pod.spec?.schedulingGates?.findIndex(({ name }) => name === START_GATE) ?? -1;
    if (index < 0) return;

    await this.request(
      'start',
      sandboxId,
      (options) =>
        this.core.patchNamespacedPod(
          {
            ...this.address('start', sandboxId),
            body: [
              { op: 'test', path: '/metadata/uid', value: pod.metadata?.uid },
              {
                op: 'test',
                path: '/metadata/resourceVersion',
                value: pod.metadata?.resourceVersion,
              },
              { op: 'remove', path: `/spec/schedulingGates/${String(index)}` },
            ],
          },
          options,
        ),
      signal,
      PatchStrategy.JsonPatch,
    );
  }

  /**
   * Deletes the Pod after giving its runner the requested grace period.
   * @param sandboxId - Sandbox id.
   * @param timeoutSeconds - Grace period before Kubernetes kills the runner.
   * @param signal - Cancellation signal of the owning attempt.
   * @throws Error when ownership cannot be verified or deletion fails.
   */
  async stop(sandboxId: string, timeoutSeconds: number, signal?: AbortSignal): Promise<void> {
    await this.deletePod('stop', sandboxId, Math.max(0, Math.floor(timeoutSeconds)), signal);
  }

  /**
   * Updates pod requests and limits together, preserving its QoS class.
   * @param sandboxId - Sandbox to resize.
   * @param limits - CPU cores and memory bytes to assign.
   * @param signal - Cancellation signal of the owning attempt.
   * @returns Whether the node has applied the limits or the API has accepted them for application.
   */
  async resize(
    sandboxId: string,
    limits: SandboxComputeLimits,
    signal?: AbortSignal,
  ): Promise<'applied' | 'scheduled'> {
    const pod = await this.readPod('resize', sandboxId, signal);
    const index = pod?.spec?.containers.findIndex(({ name }) => name === RUNNER) ?? -1;
    const uid = pod?.metadata?.uid;
    if (uid === undefined || index < 0 || pod?.status?.phase !== 'Running') {
      throw new SandboxResizeRefused('The sandbox Pod is not running.');
    }
    const cpu = `${String(Math.round(limits.cpus * 1000))}m`;
    const memory = String(limits.memoryBytes);
    const current = pod.status.containerStatuses?.find(({ name }) => name === RUNNER)?.resources;
    const desired = pod.spec?.containers[index]?.resources;
    if (
      desired?.limits?.['cpu'] === cpu &&
      storageBytes(desired.limits['memory']) === limits.memoryBytes &&
      current?.limits?.['cpu'] === cpu &&
      storageBytes(current.limits['memory']) === limits.memoryBytes
    )
      return 'applied';
    const body = [
      { op: 'test', path: '/metadata/uid', value: uid },
      ...['requests', 'limits'].flatMap((quantity) => [
        {
          op: 'replace',
          path: `/spec/containers/${String(index)}/resources/${quantity}/cpu`,
          value: cpu,
        },
        {
          op: 'replace',
          path: `/spec/containers/${String(index)}/resources/${quantity}/memory`,
          value: memory,
        },
      ]),
    ];
    try {
      await this.request(
        'resize',
        sandboxId,
        (options) =>
          this.core.patchNamespacedPodResize(
            { ...this.address('resize', sandboxId), body },
            options,
          ),
        signal,
        PatchStrategy.JsonPatch,
      );
    } catch (error) {
      if ([403, 404, 405, 415, 422].some((status) => hasStatus(error, status))) {
        throw new SandboxResizeRefused(
          'Kubernetes refused the in-place resize. Check cluster support and permission for pods/resize.',
        );
      }
      throw error;
    }
    return 'scheduled';
  }

  /**
   * Reads the Pod and its runner container status.
   * @param sandboxId - Sandbox id.
   * @returns The observed sandbox state.
   * @throws Error if the Pod is foreign or the API cannot be reached.
   */
  async inspect(sandboxId: string): Promise<SandboxState> {
    return podState(await this.readPod('inspect', sandboxId));
  }

  /**
   * Restricted egress is not built for Kubernetes yet: always refused.
   *
   * @returns A promise that always rejects.
   * @throws KubernetesSandboxError every time.
   */
  checkRestrictedEgress(): Promise<void> {
    return Promise.reject(new KubernetesSandboxError('create', '-', RESTRICTED_EGRESS_UNSUPPORTED));
  }

  /**
   * No Pod is ever on a restricted network: restricted sandboxes are refused.
   *
   * @param _address - Ignored.
   * @returns Null.
   */
  sandboxAt(_address: string): Promise<string | null> {
    return Promise.resolve(null);
  }

  /**
   * Gets Pod IPs eligible for runner authentication.
   * @param sandboxId - Sandbox id.
   * @param token - Provisioned token that must match the running Pod.
   * @returns The live Pod IPs when the token matches, or an empty list.
   * @throws Error if the Pod is foreign or the API cannot be reached.
   */
  async runnerAddresses(sandboxId: string, token: string): Promise<string[]> {
    const pod = await this.readPod('inspect', sandboxId);
    if (token === '' || podState(pod).status !== 'running' || runnerToken(pod) !== literal(token)) {
      return [];
    }
    const ips = [pod?.status?.podIP, ...(pod?.status?.podIPs ?? []).map(({ ip }) => ip)];
    return [...new Set(ips.filter((ip): ip is string => ip !== undefined && isIP(ip) !== 0))];
  }

  /**
   * Deletes the Pod and policy, optionally deleting its workspace claim.
   * @param sandboxId - Sandbox id.
   * @param options - Whether to remove the PVC along with compute.
   * @param signal - Cancellation signal of the owning attempt.
   * @throws Error when ownership cannot be verified or deletion fails.
   */
  async remove(
    sandboxId: string,
    options: { removeVolume: boolean },
    signal?: AbortSignal,
  ): Promise<void> {
    // A one-second grace avoids Kubernetes force deletion freeing the name
    // before the kubelet confirms the process stopped.
    await this.deletePod('remove', sandboxId, 1, signal);
    const pod = this.address('remove', sandboxId);
    await this.deleteOwned(
      'remove',
      sandboxId,
      'network policy',
      (options) => this.networking.readNamespacedNetworkPolicy(pod, options),
      (uid, options) =>
        this.networking.deleteNamespacedNetworkPolicy(
          { ...pod, body: { preconditions: { uid } } },
          options,
        ),
      signal,
    );
    if (!options.removeVolume) return;
    const pvc = { ...pod, name: `${pod.name}-data` };
    await this.deleteOwned(
      'remove',
      sandboxId,
      'persistent volume claim',
      (options) => this.core.readNamespacedPersistentVolumeClaim(pvc, options),
      (uid, options) =>
        this.core.deleteNamespacedPersistentVolumeClaim(
          { ...pvc, body: { preconditions: { uid } } },
          options,
        ),
      signal,
    );
  }

  /**
   * Lists Pods owned by this installation in its sandbox namespace.
   * @returns The identified sandboxes with their observed states.
   * @throws Error if a Kubernetes list call fails.
   */
  async list(): Promise<ListedSandbox[]> {
    const result: ListedSandbox[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.request('list', this.config.namespace, (options) =>
        this.core.listNamespacedPod(
          {
            namespace: this.config.namespace,
            labelSelector: `${LABEL_MANAGED}=true,${LABEL_INSTANCE}=${this.config.instanceId},${LABEL_ROLE}=sandbox`,
            limit: 500,
            _continue: cursor,
          },
          options,
        ),
      );
      for (const pod of page.items) {
        const sandboxId = pod.metadata?.labels?.[LABEL_SANDBOX_ID];
        const providerRef = pod.metadata?.name;
        if (
          sandboxId !== undefined &&
          SANDBOX_ID_PATTERN.test(sandboxId) &&
          providerRef === this.address('list', sandboxId).name &&
          this.owns(sandboxId, pod)
        ) {
          result.push({ sandboxId, providerRef, state: podState(pod) });
        }
      }
      cursor = page.metadata?._continue;
    } while (cursor);
    return result;
  }

  /**
   * Removes an owned account credential claim once Kubernetes releases it.
   * @param accountId - Agent account ID.
   * @param signal - Cancellation signal of the caller.
   * @throws Error when ownership cannot be verified or deletion fails.
   */
  async removeAgentHome(accountId: string, signal?: AbortSignal): Promise<void> {
    const claim = this.homeAddress('remove-agent-home', accountId);
    await this.deleteOwned(
      'remove-agent-home',
      accountId,
      'agent credential claim',
      (options) => this.core.readNamespacedPersistentVolumeClaim(claim, options),
      (uid, options) =>
        this.core.deleteNamespacedPersistentVolumeClaim(
          { ...claim, body: { preconditions: { uid } } },
          options,
        ),
      signal,
      0,
      this.homeLabels(accountId),
    );
  }

  private async ensureAgentHome(accountId: string, signal?: AbortSignal): Promise<string> {
    const claim = this.homeAddress('create', accountId);
    const labels = this.homeLabels(accountId);
    await this.ensure(
      accountId,
      'agent credential claim',
      (options) =>
        this.core.createNamespacedPersistentVolumeClaim(
          {
            namespace: claim.namespace,
            body: {
              metadata: { name: claim.name, labels },
              spec: {
                accessModes: ['ReadWriteMany'],
                storageClassName: this.config.storageClass,
                resources: { requests: { storage: '128Mi' } },
              },
            },
          },
          options,
        ),
      (options) => this.core.readNamespacedPersistentVolumeClaim(claim, options),
      signal,
      labels,
    );
    return claim.name;
  }

  private homeLabels(accountId: string): Record<string, string> {
    return {
      [LABEL_MANAGED]: 'true',
      [LABEL_INSTANCE]: this.config.instanceId,
      [LABEL_ROLE]: 'agent-home',
      [LABEL_AGENT_ACCOUNT_ID]: accountId,
    };
  }

  private homeAddress(operation: Operation, accountId: string) {
    if (!SANDBOX_ID_PATTERN.test(accountId))
      throw new KubernetesSandboxError(operation, accountId, 'agent account ID must be a UUID');
    return {
      namespace: this.config.namespace,
      name: `${AGENT_HOME_VOLUME_PREFIX}${accountId.toLowerCase()}`,
    };
  }

  private pod(
    spec: SandboxSpec,
    name: string,
    claimName: string,
    labels: Record<string, string>,
    agentHomeClaim: string | undefined,
  ): V1Pod {
    const hardened = spec.profile === 'hardened';
    const env = hardened ? { ...spec.env, HOME: '/tmp' } : spec.env;
    const resources = {
      cpu: `${String(Math.round(spec.resources.cpus * 1000))}m`,
      memory: String(spec.resources.memoryBytes),
      ...(spec.resources.diskBytes === undefined
        ? {}
        : {
            'ephemeral-storage': String(spec.resources.diskBytes),
          }),
    };
    return {
      metadata: { name, labels },
      spec: {
        automountServiceAccountToken: false,
        enableServiceLinks: false,
        restartPolicy: 'Never',
        // The Pod sandbox's init process reaps orphaned tool processes.
        shareProcessNamespace: true,
        schedulingGates: [{ name: START_GATE }],
        ...(this.config.userNamespaces === true ? { hostUsers: false } : {}),
        securityContext: {
          runAsNonRoot: true,
          runAsUser: SANDBOX_AGENT_ID,
          runAsGroup: SANDBOX_AGENT_ID,
          fsGroup: SANDBOX_AGENT_ID,
          fsGroupChangePolicy: 'OnRootMismatch',
        },
        volumes: [
          { name: DATA_VOLUME, persistentVolumeClaim: { claimName } },
          ...(agentHomeClaim === undefined
            ? []
            : [
                {
                  name: AGENT_HOME_VOLUME,
                  persistentVolumeClaim: { claimName: agentHomeClaim },
                },
              ]),
          ...(hardened
            ? [{ name: 'tmp', emptyDir: { medium: 'Memory', sizeLimit: `${HARDENED_TMP_MIB}Mi` } }]
            : []),
        ],
        containers: [
          {
            name: RUNNER,
            image: spec.image,
            args: spec.command?.map(literal),
            // A new PVC hides the image's /data/workspace. The runner creates it.
            workingDir: SANDBOX_DATA_DIR,
            env: Object.entries(env).map(([name, value]) => ({ name, value: literal(value) })),
            resources: { requests: resources, limits: resources },
            securityContext: {
              privileged: false,
              capabilities: hardened
                ? { drop: ['ALL'] }
                : { drop: ['ALL'], add: [...STANDARD_SANDBOX_CAPABILITIES] },
              allowPrivilegeEscalation: !hardened,
              readOnlyRootFilesystem: hardened,
              seccompProfile: { type: 'RuntimeDefault' },
            },
            volumeMounts: [
              { name: DATA_VOLUME, mountPath: SANDBOX_DATA_DIR },
              ...(agentHomeClaim === undefined
                ? []
                : [
                    {
                      name: AGENT_HOME_VOLUME,
                      mountPath: AGENT_HOME_DIR,
                      ...(spec.agentHome?.readOnly === true ? { readOnly: true } : {}),
                    },
                  ]),
              ...(hardened ? [{ name: 'tmp', mountPath: '/tmp' }] : []),
            ],
          },
        ],
      },
    };
  }

  private policy(name: string, labels: Record<string, string>): V1NetworkPolicy {
    return {
      metadata: { name, labels },
      spec: {
        podSelector: { matchLabels: labels },
        policyTypes: ['Ingress', 'Egress'],
        ingress: [],
        egress: [
          {
            to: [
              {
                namespaceSelector: {
                  matchLabels: { [NAMESPACE_LABEL]: this.config.serverNamespace },
                },
                podSelector: {
                  matchLabels: { [LABEL_ROLE]: 'server', [LABEL_INSTANCE]: this.config.instanceId },
                },
              },
            ],
            ports: [{ protocol: 'TCP', port: this.config.serverPort }],
          },
          {
            to: [
              {
                namespaceSelector: { matchLabels: { [NAMESPACE_LABEL]: 'kube-system' } },
                podSelector: { matchLabels: { 'k8s-app': 'kube-dns' } },
              },
            ],
            ports: [
              { protocol: 'UDP', port: 53 },
              { protocol: 'TCP', port: 53 },
            ],
          },
          // An empty 'to' would allow all destinations, so omit the rule entirely.
          ...this.config.egressCidrs.map((cidr) => ({
            to: [{ ipBlock: { cidr } }],
            ports: [{ protocol: 'TCP' }],
          })),
        ],
      },
    };
  }

  private address(operation: Operation, sandboxId: string) {
    if (!SANDBOX_ID_PATTERN.test(sandboxId)) {
      throw new KubernetesSandboxError(operation, 'sandbox', 'expected a UUID');
    }
    return {
      namespace: this.config.namespace,
      name: `${SANDBOX_CONTAINER_PREFIX}${sandboxId.toLowerCase()}`,
    };
  }

  private labels(sandboxId: string): Record<string, string> {
    return {
      [LABEL_MANAGED]: 'true',
      [LABEL_INSTANCE]: this.config.instanceId,
      [LABEL_SANDBOX_ID]: sandboxId,
      [LABEL_ROLE]: 'sandbox',
    };
  }

  private owns(sandboxId: string, resource: Resource): boolean {
    return Object.entries(this.labels(sandboxId)).every(
      ([key, value]) => resource.metadata?.labels?.[key] === value,
    );
  }

  private assertOwned(
    operation: Operation,
    sandboxId: string,
    kind: string,
    resource: Resource,
    labels = this.labels(sandboxId),
  ) {
    if (
      !Object.entries(labels).every(([key, value]) => resource.metadata?.labels?.[key] === value)
    ) {
      throw new KubernetesSandboxError(operation, sandboxId, `${kind} has foreign labels`, 409);
    }
  }

  private assertActive(operation: Operation, sandboxId: string, resource: Resource) {
    if (resource.metadata?.deletionTimestamp !== undefined) {
      throw new KubernetesSandboxError(operation, sandboxId, 'resource is terminating', 409);
    }
  }

  private assertAttempt(pod: V1Pod | null, spec: SandboxSpec) {
    if (pod === null) return;
    this.assertActive('create', spec.sandboxId, pod);
    if (this.config.userNamespaces === true && pod.spec?.hostUsers !== false) {
      throw new KubernetesSandboxError(
        'create',
        spec.sandboxId,
        'pod user namespaces are unavailable',
      );
    }
    if (
      spec.profile === 'hardened' &&
      pod.spec?.containers.find(({ name }) => name === RUNNER)?.securityContext
        ?.readOnlyRootFilesystem !== true
    ) {
      throw new KubernetesSandboxError('create', spec.sandboxId, 'pod is not hardened');
    }
    const expected = spec.env[RUNNER_TOKEN_ENV];
    if (expected !== undefined && runnerToken(pod) !== literal(expected)) {
      throw new KubernetesSandboxError(
        'create',
        spec.sandboxId,
        'pod has another runner token',
        409,
      );
    }
  }

  private async ensure<T extends Resource>(
    sandboxId: string,
    kind: string,
    create: (options: ConfigurationOptions) => Promise<T>,
    read: (options: ConfigurationOptions) => Promise<T>,
    signal?: AbortSignal,
    labels?: Record<string, string>,
  ): Promise<T> {
    let resource: T;
    try {
      resource = await this.request('create', sandboxId, create, signal);
    } catch (error) {
      if (!hasStatus(error, 409)) throw error;
      resource = await this.request('create', sandboxId, read, signal);
    }
    this.assertOwned('create', sandboxId, kind, resource, labels);
    this.assertActive('create', sandboxId, resource);
    return resource;
  }

  private async readPod(operation: Operation, sandboxId: string, signal?: AbortSignal) {
    const address = this.address(operation, sandboxId);
    const pod = await this.readOrMissing(
      operation,
      sandboxId,
      (options) => this.core.readNamespacedPod(address, options),
      signal,
    );
    if (pod !== null) this.assertOwned(operation, sandboxId, 'pod', pod);
    return pod;
  }

  private async deletePod(
    operation: 'stop' | 'remove',
    sandboxId: string,
    gracePeriodSeconds: number,
    signal?: AbortSignal,
  ): Promise<void> {
    const address = this.address(operation, sandboxId);
    await this.deleteOwned(
      operation,
      sandboxId,
      'pod',
      (options) => this.core.readNamespacedPod(address, options),
      (uid, options) =>
        this.core.deleteNamespacedPod(
          { ...address, body: { preconditions: { uid }, gracePeriodSeconds } },
          options,
        ),
      signal,
      gracePeriodSeconds * 1000,
    );
  }

  private async deleteOwned(
    operation: 'stop' | 'remove' | 'remove-agent-home',
    sandboxId: string,
    kind: string,
    read: (options: ConfigurationOptions) => Promise<Resource>,
    remove: (uid: string, options: ConfigurationOptions) => Promise<unknown>,
    attempt?: AbortSignal,
    graceMs = 0,
    labels?: Record<string, string>,
  ): Promise<void> {
    const timeout = AbortSignal.timeout(this.requestTimeoutMs + graceMs);
    const signal = attempt === undefined ? timeout : AbortSignal.any([attempt, timeout]);
    const resource = await this.readOrMissing(operation, sandboxId, read, signal);
    if (resource === null) return;
    this.assertOwned(operation, sandboxId, kind, resource, labels);
    const uid = resource.metadata?.uid;
    if (!uid) throw new KubernetesSandboxError(operation, sandboxId, `${kind} UID is missing`);

    await this.readOrMissing(operation, sandboxId, (options) => remove(uid, options), signal);
    for (;;) {
      const remaining = await this.readOrMissing(operation, sandboxId, read, signal);
      if (remaining === null) return;
      if (remaining.metadata?.uid !== uid) {
        throw new KubernetesSandboxError(
          operation,
          sandboxId,
          `${kind} was replaced during deletion`,
          409,
        );
      }
      await sleep(250, undefined, { signal });
    }
  }

  private async readOrMissing<T>(
    operation: Operation,
    sandboxId: string,
    call: (options: ConfigurationOptions) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T | null> {
    try {
      return await this.request(operation, sandboxId, call, signal);
    } catch (error) {
      if (hasStatus(error, 404)) return null;
      throw error;
    }
  }

  private async request<T>(
    operation: Operation,
    sandboxId: string,
    call: (options: ConfigurationOptions) => Promise<T>,
    attempt?: AbortSignal,
    contentType?: string,
  ): Promise<T> {
    const timeout = AbortSignal.timeout(this.requestTimeoutMs);
    const signal = attempt === undefined ? timeout : AbortSignal.any([attempt, timeout]);
    try {
      signal.throwIfAborted();
      return await call({
        middleware: [
          {
            pre: (request) => {
              request.setSignal(signal);
              if (contentType !== undefined) request.setHeaderParam('Content-Type', contentType);
              return new Observable(Promise.resolve(request));
            },
            post: (response) => new Observable(Promise.resolve(response)),
          },
        ],
      });
    } catch (error) {
      // Admission responses can quote submitted environment values. Avoid
      // carrying the raw response or request error anywhere outside the client.
      const status = error instanceof ApiException ? error.code : null;
      const message = signal.aborted
        ? 'request cancelled or timed out'
        : status === null
          ? 'API request failed'
          : `API returned HTTP ${String(status)}`;
      throw new KubernetesSandboxError(operation, sandboxId, message, status);
    }
  }
}

function hasStatus(error: unknown, status: number): boolean {
  return error instanceof KubernetesSandboxError && error.statusCode === status;
}

/**
 * Escapes dollars that kubelet would expand in environment values and arguments.
 * @param value - Literal value to pass to the runner.
 * @returns The value as encoded for the Pod spec.
 */
function literal(value: string): string {
  return value.replaceAll('$', () => '$$');
}

function runnerToken(pod: V1Pod | null): string | undefined {
  return pod?.spec?.containers
    .find(({ name }) => name === RUNNER)
    ?.env?.find(({ name }) => name === RUNNER_TOKEN_ENV)?.value;
}

function podState(pod: V1Pod | null): SandboxState {
  if (pod === null) return { ...EMPTY_STATE, status: 'missing' };
  const state = pod.status?.containerStatuses?.find(({ name }) => name === RUNNER)?.state;
  const phase = pod.status?.phase;
  if (pod.metadata?.deletionTimestamp !== undefined) return { ...EMPTY_STATE, status: 'other' };
  if (state?.terminated !== undefined || phase === 'Failed' || phase === 'Succeeded') {
    const terminated = state?.terminated;
    const oomKilled = terminated?.reason === 'OOMKilled';
    return {
      status: 'exited',
      exitCode: terminated?.exitCode ?? null,
      oomKilled,
      error: oomKilled ? 'OOMKilled' : pod.status?.reason === 'Evicted' ? 'Evicted' : null,
      startedAt: terminated?.startedAt?.toISOString() ?? null,
      finishedAt: terminated?.finishedAt?.toISOString() ?? null,
    };
  }
  if (phase === 'Running' && state?.running !== undefined) {
    return {
      ...EMPTY_STATE,
      status: 'running',
      startedAt: state.running.startedAt?.toISOString() ?? null,
    };
  }
  return {
    ...EMPTY_STATE,
    status: phase === 'Pending' || phase === undefined ? 'created' : 'other',
  };
}
