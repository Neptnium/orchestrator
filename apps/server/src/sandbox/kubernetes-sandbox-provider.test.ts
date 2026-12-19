import type { V1NetworkPolicy, V1PersistentVolumeClaim, V1Pod } from '@kubernetes/client-node';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startFakeKubernetes } from '../../test/fake-kubernetes.js';
import {
  KubernetesSandboxProvider,
  type KubernetesSandboxConfig,
} from './kubernetes-sandbox-provider.js';
import type { SandboxSpec } from './sandbox-provider.js';

const namespace = 'sandboxes';
const token = 'synthetic-token';
const sandboxId = 'c0ffee00-0000-4000-8000-000000000001';
const spec: SandboxSpec = {
  sandboxId,
  image: 'runner:test',
  env: { ORCH_RUNNER_TOKEN: token, EXAMPLE: 'literal $(ORCH_RUNNER_TOKEN)' },
  resources: { cpus: 1.25, memoryBytes: 512 * 1024 ** 2, pidsLimit: 256 },
  command: ['--test', '$unexpanded'],
};

describe('KubernetesSandboxProvider over HTTP', () => {
  let api: Awaited<ReturnType<typeof startFakeKubernetes>>;
  let provider: KubernetesSandboxProvider;
  let closeApi: (() => Promise<void>) | undefined;
  let config: KubernetesSandboxConfig;

  beforeEach(async () => {
    api = await startFakeKubernetes();
    closeApi = api.close;
    config = {
      namespace,
      kubeconfigPath: api.kubeconfigPath,
      instanceId: 'test',
      serverNamespace: 'control',
      serverPort: 3030,
      volumeMiB: 4096,
      storageClass: 'test-storage',
      egressCidrs: ['192.0.2.0/24'],
    };
    provider = new KubernetesSandboxProvider(config);
  });
  afterEach(async () => {
    await closeApi?.();
    closeApi = undefined;
  });

  it('probes reachability with a single pod list limited to one item', async () => {
    await provider.probe(AbortSignal.timeout(2000));
    expect(api.calls).toHaveLength(1);
    expect(api.calls[0]).toMatchObject({ method: 'GET', kind: 'pods', namespace });
    expect(api.calls[0]?.query.get('limit')).toBe('1');
    const aborted = new AbortController();
    aborted.abort();
    await expect(provider.probe(aborted.signal)).rejects.toThrow();
  });

  it('patches CPU and memory in place using the owned Pod resize subresource', async () => {
    const { providerRef } = await provider.create(spec);
    const pod = api.store(namespace).pods.get(providerRef) as V1Pod;
    pod.status = { phase: 'Running' };
    const limits = { cpus: 2.5, memoryBytes: 1024 ** 3 };
    await expect(provider.resize(sandboxId, limits)).resolves.toBe('scheduled');
    expect(api.calls.filter(({ method }) => method === 'PATCH')).toMatchObject([
      { name: providerRef, subresource: 'resize' },
    ]);
    const quantity = { cpu: '2500m', memory: String(limits.memoryBytes) };
    expect(pod.spec?.containers[0]?.resources).toEqual({ requests: quantity, limits: quantity });
    expect(api.calls.some(({ method }) => method === 'DELETE')).toBe(false);
  });

  it('keeps the existing Pod and its limits when in-place resize is unavailable', async () => {
    const { providerRef } = await provider.create(spec);
    const pod = api.store(namespace).pods.get(providerRef) as V1Pod;
    pod.status = { phase: 'Running' };
    api.intercept(({ subresource }, response) => {
      if (subresource !== 'resize') return false;
      response.writeHead(404, { 'content-type': 'application/json' }).end('{}');
      return true;
    });
    await expect(provider.resize(sandboxId, { cpus: 3, memoryBytes: 1024 ** 3 })).rejects.toThrow(
      'Kubernetes refused the in-place resize',
    );
    expect(api.store(namespace).pods.get(providerRef)).toBe(pod);
    expect(pod.spec?.containers[0]?.resources?.limits?.['cpu']).toBe('1250m');
    expect(api.calls.some(({ method }) => method === 'DELETE')).toBe(false);
  });

  it('mounts a credential claim per account and keeps it across sandbox removal', async () => {
    const accountId = 'c0ffee00-0000-4000-8000-000000000022';
    const claimName = `orch-home-${accountId}`;
    const resources = api.store(namespace);
    const first = await provider.create({ ...spec, agentHome: { accountId } });
    expect(
      (resources.persistentvolumeclaims.get(claimName) as V1PersistentVolumeClaim).spec
        ?.accessModes,
    ).toEqual(['ReadWriteMany']);
    expect((resources.pods.get(first.providerRef) as V1Pod).spec?.volumes).toContainEqual({
      name: 'agent-home',
      persistentVolumeClaim: { claimName },
    });
    await provider.remove(sandboxId, { removeVolume: true });
    expect(resources.persistentvolumeclaims.has(claimName)).toBe(true);
    await provider.removeAgentHome(accountId);
    expect(resources.persistentvolumeclaims.has(claimName)).toBe(false);
  });

  it('sets the hardened security context and opts into pod user namespaces when configured', async () => {
    const hardened = { ...spec, profile: 'hardened' as const };
    await expect(provider.create(hardened)).rejects.toThrow('podPidsLimit');
    expect(api.calls).toEqual([]);

    provider = new KubernetesSandboxProvider({
      ...config,
      podPidsLimit: 256,
      userNamespaces: true,
    });
    const { providerRef, volumeRef } = await provider.create(hardened);
    const pod = api.store(namespace).pods.get(providerRef) as V1Pod;
    expect(pod.spec).toMatchObject({
      hostUsers: false,
      securityContext: { runAsNonRoot: true, runAsUser: 1001, runAsGroup: 1001, fsGroup: 1001 },
      volumes: [
        { name: 'sandbox-data', persistentVolumeClaim: { claimName: volumeRef } },
        { name: 'tmp', emptyDir: { medium: 'Memory', sizeLimit: '256Mi' } },
      ],
      containers: [
        {
          securityContext: {
            privileged: false,
            capabilities: { drop: ['ALL'] },
            allowPrivilegeEscalation: false,
            readOnlyRootFilesystem: true,
            seccompProfile: { type: 'RuntimeDefault' },
          },
          volumeMounts: [
            { name: 'sandbox-data', mountPath: '/data' },
            { name: 'tmp', mountPath: '/tmp' },
          ],
        },
      ],
    });
    expect(pod.spec?.containers[0]?.env).toContainEqual({ name: 'HOME', value: '/tmp' });
    expect(pod.spec?.containers[0]?.securityContext?.capabilities?.add).toBeUndefined();
  });

  it('refuses restricted egress before creating any resources: not supported on Kubernetes yet', async () => {
    await expect(provider.create({ ...spec, restrictedEgress: true })).rejects.toThrow(
      'restricted egress requires Docker',
    );
    await expect(provider.checkRestrictedEgress()).rejects.toThrow(
      'restricted egress requires Docker',
    );
    await expect(provider.sandboxAt('10.0.0.5')).resolves.toBeNull();
    expect(api.calls).toEqual([]);
  });

  it('requires workspace quota support and applies disk limits to the claim and pod', async () => {
    const diskBytes = 512 * 1024 ** 2;
    const capped = { ...spec, resources: { ...spec.resources, diskBytes } };
    await expect(provider.create(capped)).rejects.toThrow('quota-enforcing storage class');
    expect(api.calls).toEqual([]);

    provider = new KubernetesSandboxProvider({ ...config, volumeQuotaEnforced: true });
    const handle = await provider.create(capped);
    const resources = api.store(namespace);
    expect(resources.persistentvolumeclaims.get(handle.volumeRef)).toMatchObject({
      spec: { resources: { requests: { storage: String(diskBytes) } } },
    });
    expect(resources.pods.get(handle.providerRef)).toMatchObject({
      spec: { containers: [{ resources: { limits: { 'ephemeral-storage': String(diskBytes) } } }] },
    });
    const claim = resources.persistentvolumeclaims.get(handle.volumeRef) as V1PersistentVolumeClaim;
    claim.status = { capacity: { storage: '1Gi' } };
    await expect(provider.create(capped)).rejects.toThrow('above the disk policy limit');
    await provider.stop(sandboxId, 5);
    await provider.remove(sandboxId, { removeVolume: false });
    await expect(
      provider.create({ ...capped, existingVolumeRef: handle.volumeRef }),
    ).rejects.toThrow('above the disk policy limit');
    expect(resources.pods.size).toBe(0);
    expect(resources.persistentvolumeclaims.get(handle.volumeRef)).toBe(claim);
  });

  it('creates one gated Pod with limits, a PVC and a scoped policy, then starts once', async () => {
    const { providerRef, volumeRef } = await provider.create(spec);
    const resources = api.store(namespace);
    const pod = resources.pods.get(providerRef) as V1Pod;
    const pvc = resources.persistentvolumeclaims.get(volumeRef) as V1PersistentVolumeClaim;
    const policy = resources.networkpolicies.get(providerRef) as V1NetworkPolicy;

    expect(api.calls.filter((call) => call.method === 'POST').map(({ kind }) => kind)).toEqual([
      'persistentvolumeclaims',
      'networkpolicies',
      'pods',
    ]);
    const labels = {
      'orch.managed': 'true',
      'orch.instance': 'test',
      'orch.sandbox.id': sandboxId,
      'orch.role': 'sandbox',
    };
    expect(pod.metadata?.labels).toEqual(labels);
    expect(pvc.metadata?.labels).toEqual(labels);
    expect(policy.metadata?.labels).toEqual(labels);
    expect(pvc.spec).toEqual({
      accessModes: ['ReadWriteOnce'],
      storageClassName: 'test-storage',
      resources: { requests: { storage: '4096Mi' } },
    });
    expect(policy.spec).toEqual({
      podSelector: { matchLabels: labels },
      policyTypes: ['Ingress', 'Egress'],
      ingress: [],
      egress: [
        {
          to: [
            {
              namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'control' } },
              podSelector: { matchLabels: { 'orch.role': 'server', 'orch.instance': 'test' } },
            },
          ],
          ports: [{ protocol: 'TCP', port: 3030 }],
        },
        {
          to: [
            {
              namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'kube-system' } },
              podSelector: { matchLabels: { 'k8s-app': 'kube-dns' } },
            },
          ],
          ports: [
            { protocol: 'UDP', port: 53 },
            { protocol: 'TCP', port: 53 },
          ],
        },
        { to: [{ ipBlock: { cidr: '192.0.2.0/24' } }], ports: [{ protocol: 'TCP' }] },
      ],
    });
    const caps = { cpu: '1250m', memory: '536870912' };
    expect(pod.spec).toMatchObject({
      automountServiceAccountToken: false,
      enableServiceLinks: false,
      restartPolicy: 'Never',
      shareProcessNamespace: true,
      schedulingGates: [{ name: 'orch.start' }],
      securityContext: { runAsNonRoot: true, runAsUser: 1001, runAsGroup: 1001, fsGroup: 1001 },
      volumes: [{ name: 'sandbox-data', persistentVolumeClaim: { claimName: volumeRef } }],
      containers: [
        {
          name: 'runner',
          image: spec.image,
          env: [
            { name: 'ORCH_RUNNER_TOKEN', value: token },
            { name: 'EXAMPLE', value: 'literal $$(ORCH_RUNNER_TOKEN)' },
          ],
          args: ['--test', '$$unexpanded'],
          workingDir: '/data',
          volumeMounts: [{ name: 'sandbox-data', mountPath: '/data' }],
          resources: { requests: caps, limits: caps },
          securityContext: {
            privileged: false,
            capabilities: {
              drop: ['ALL'],
              add: ['CHOWN', 'DAC_OVERRIDE', 'FOWNER', 'FSETID', 'SETGID', 'SETUID'],
            },
            allowPrivilegeEscalation: true,
            readOnlyRootFilesystem: false,
            seccompProfile: { type: 'RuntimeDefault' },
          },
        },
      ],
    });
    expect(pod.spec?.hostUsers).toBeUndefined();
    expect(pod.spec?.containers[0]?.command).toBeUndefined();
    expect((await provider.inspect(sandboxId)).status).toBe('created');
    await expect(provider.create(spec)).resolves.toEqual({ sandboxId, providerRef, volumeRef });
    await expect(
      provider.create({ ...spec, env: { ORCH_RUNNER_TOKEN: 'new-attempt' } }),
    ).rejects.toThrow('pod has another runner token');
    await provider.start(sandboxId);
    await provider.start(sandboxId);
    expect(pod.spec?.schedulingGates).toEqual([]);
    expect(api.calls.filter((call) => call.method === 'PATCH')).toHaveLength(1);
  });

  it('reports the live Pod IPs only for the provisioned token, then reports an OOM exit', async () => {
    const { providerRef } = await provider.create(spec);
    await provider.start(sandboxId);
    const pod = api.store(namespace).pods.get(providerRef) as V1Pod;
    const startedAt = new Date('2026-01-01T10:00:00Z');
    const finishedAt = new Date('2026-01-01T10:01:00Z');
    const status = {
      name: 'runner',
      ready: true,
      image: spec.image,
      imageID: 'test',
      restartCount: 0,
    };
    pod.status = {
      phase: 'Running',
      podIP: '192.0.2.2',
      podIPs: [{ ip: '192.0.2.2' }, { ip: '2001:db8::2' }],
      containerStatuses: [{ ...status, state: { running: { startedAt } } }],
    };
    await expect(provider.runnerAddresses(sandboxId, 'wrong-token')).resolves.toEqual([]);
    await expect(provider.runnerAddresses(sandboxId, token)).resolves.toEqual([
      '192.0.2.2',
      '2001:db8::2',
    ]);
    expect(await provider.inspect(sandboxId)).toMatchObject({
      status: 'running',
      startedAt: startedAt.toISOString(),
    });

    pod.status.phase = 'Failed';
    pod.status.containerStatuses = [
      {
        ...status,
        state: { terminated: { exitCode: 137, reason: 'OOMKilled', startedAt, finishedAt } },
      },
    ];
    expect(await provider.inspect(sandboxId)).toEqual({
      status: 'exited',
      exitCode: 137,
      oomKilled: true,
      error: 'OOMKilled',
      startedAt: startedAt.toISOString(),
      finishedAt: finishedAt.toISOString(),
    });
    await expect(provider.runnerAddresses(sandboxId, token)).resolves.toEqual([]);
  });

  it('retains the claim through stop and replacement, and deletes it on request', async () => {
    const { providerRef, volumeRef } = await provider.create(spec);
    const resources = api.store(namespace);
    const claim = resources.persistentvolumeclaims.get(volumeRef);
    await provider.stop(sandboxId, 5);
    await provider.stop(sandboxId, 5);
    expect(resources.pods.size).toBe(0);
    expect(resources.persistentvolumeclaims.get(volumeRef)).toBe(claim);
    await provider.remove(sandboxId, { removeVolume: false });
    expect(resources.networkpolicies.size).toBe(0);
    await provider.create({
      ...spec,
      existingVolumeRef: volumeRef,
      env: { ORCH_RUNNER_TOKEN: 'replacement' },
    });
    expect(
      api.calls.filter(
        ({ method, kind }) => method === 'POST' && kind === 'persistentvolumeclaims',
      ),
    ).toHaveLength(1);
    expect(resources.pods.has(providerRef)).toBe(true);
    expect(resources.persistentvolumeclaims.get(volumeRef)).toBe(claim);
    await provider.remove(sandboxId, { removeVolume: true });
    await provider.remove(sandboxId, { removeVolume: true });
    expect(
      resources.pods.size + resources.persistentvolumeclaims.size + resources.networkpolicies.size,
    ).toBe(0);
    expect((await provider.inspect(sandboxId)).status).toBe('missing');
  });

  it('creates a fresh claim after a reset and never reuses one still terminating', async () => {
    const { volumeRef } = await provider.create(spec);
    const resources = api.store(namespace);
    const before = resources.persistentvolumeclaims.get(volumeRef)?.metadata?.uid;
    // The reset sequence of SandboxesService.resetToCleanImage, then provisioning.
    await provider.remove(sandboxId, { removeVolume: true });
    await provider.create({ ...spec, env: { ORCH_RUNNER_TOKEN: 'after-reset' } });
    const after = resources.persistentvolumeclaims.get(volumeRef)?.metadata?.uid;
    expect(after).toBeDefined();
    expect(after).not.toBe(before);

    // A claim whose deletion waits on a finalizer is refused: the provisioning
    // job fails and retries until it is gone.
    await provider.remove(sandboxId, { removeVolume: false });
    const claim = resources.persistentvolumeclaims.get(volumeRef);
    if (claim?.metadata === undefined) throw new Error('missing claim');
    claim.metadata.deletionTimestamp = new Date();
    await expect(provider.create(spec)).rejects.toThrow(/terminating/);
    expect(resources.pods.size).toBe(0);
  });

  it('refuses to wake when the workspace claim is missing', async () => {
    const { volumeRef } = await provider.create(spec);
    await provider.remove(sandboxId, { removeVolume: true });
    await expect(provider.create({ ...spec, existingVolumeRef: volumeRef })).rejects.toThrow();
    expect(api.store(namespace).persistentvolumeclaims.size).toBe(0);
    expect(api.store(namespace).pods.size).toBe(0);
  });

  it('keeps the policy until the terminating Pod is gone', async () => {
    const { providerRef } = await provider.create(spec);
    const resources = api.store(namespace);
    api.delayPodDeletion();
    const removing = provider.remove(sandboxId, { removeVolume: true });
    await expect
      .poll(() => resources.pods.get(providerRef)?.metadata?.deletionTimestamp)
      .toBeDefined();
    expect(resources.networkpolicies.has(providerRef)).toBe(true);
    expect(resources.persistentvolumeclaims.size).toBe(1);
    resources.pods.delete(providerRef);
    await removing;
    expect(resources.networkpolicies.size + resources.persistentvolumeclaims.size).toBe(0);
  });

  it('retrieves pages and refuses changes to a foreign resource with the expected name', async () => {
    const foreignId = 'c0ffee00-0000-4000-8000-000000000002';
    const { providerRef } = await provider.create({ ...spec, sandboxId: foreignId });
    const foreign = api.store(namespace).pods.get(providerRef);
    if (foreign?.metadata?.labels === undefined) throw new Error('test pod missing labels');
    foreign.metadata.labels['orch.instance'] = 'another-installation';
    const { providerRef: ownedRef } = await provider.create(spec);

    expect(await provider.list()).toMatchObject([{ sandboxId, providerRef: ownedRef }]);
    expect(
      api.calls.filter(({ method, name }) => method === 'GET' && name === undefined),
    ).toHaveLength(2);
    await expect(provider.start(foreignId)).rejects.toThrow('foreign labels');
    await expect(provider.remove(foreignId, { removeVolume: true })).rejects.toThrow(
      'foreign labels',
    );
    expect(api.store(namespace).pods.get(providerRef)).toBe(foreign);
    expect(api.calls.some(({ method }) => method === 'DELETE' || method === 'PATCH')).toBe(false);
  });

  it('retries partial creation without leaking the API rejection body', async () => {
    api.intercept(({ method, kind }, response) => {
      if (method !== 'POST' || kind !== 'pods') return false;
      response.writeHead(422, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ message: token }));
      return true;
    });
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await expect(provider.create(spec)).rejects.toThrow('HTTP 422');
      const rejected = await provider.create(spec).catch((error: unknown) => error);
      expect(String(rejected)).not.toContain(token);
      expect(consoleError).not.toHaveBeenCalled();
    } finally {
      consoleError.mockRestore();
    }
    const resources = api.store(namespace);
    const priorClaim = [...resources.persistentvolumeclaims.values()][0];
    api.intercept(undefined);
    const { volumeRef } = await provider.create(spec);
    expect(resources.persistentvolumeclaims.get(volumeRef)).toBe(priorClaim);
    expect(resources.pods.size).toBe(1);
  });

  it('cancels an active API request and avoids subsequent mutations', async () => {
    const controller = new AbortController();
    let connectionClosed = false;
    api.intercept(({ method, kind }, response) => {
      if (method !== 'POST' || kind !== 'persistentvolumeclaims') return false;
      response.once('close', () => {
        connectionClosed = true;
      });
      return true;
    });
    const creating = provider.create(spec, controller.signal).catch((error: unknown) => error);
    await expect.poll(() => api.calls.some(({ method }) => method === 'POST')).toBe(true);
    controller.abort();
    expect(String(await creating)).toContain('request cancelled or timed out');
    await expect.poll(() => connectionClosed).toBe(true);
    expect(api.calls.map(({ method, kind }) => [method, kind])).toEqual([
      ['GET', 'pods'],
      ['POST', 'persistentvolumeclaims'],
    ]);
  });
});
