# Kubernetes sandboxes

Set `ORCH_SANDBOX_PROVIDER=kubernetes` on the server to run each sandbox in
its own Pod. Docker remains the default. The server creates a
PersistentVolumeClaim (PVC), a NetworkPolicy, and a Pod using the sandbox image
already selected for the session's driver. The PVC is mounted at `/data`.
Stop removes the Pod and policy and retains the claim. Deleting the session
and its sandbox removes the claim. The StorageClass controls what happens to
the backing volume when the claim is deleted. CLI sign-in accounts require
Docker's account credential volumes.

Use a separate database for a separate installation. Before switching an
existing installation between providers, stop and delete the old provider's
sandboxes. Before switching from Docker to Kubernetes, also remove CLI sign-in
accounts so Docker can delete their credential volumes. The selection applies to
the whole server and there is no workspace migration between Docker volumes and
Kubernetes claims.

## Settings

| Environment variable                    | Default                | Use                                                                            |
| --------------------------------------- | ---------------------- | ------------------------------------------------------------------------------ |
| `ORCH_SANDBOX_PROVIDER`                 | `docker`               | Set to `kubernetes` to enable this provider.                                   |
| `ORCH_KUBERNETES_NAMESPACE`             | `default`              | Existing namespace for Pods, PVCs and NetworkPolicies.                         |
| `ORCH_KUBERNETES_KUBECONFIG`            | In-cluster credentials | Explicit kubeconfig file path. Its current context is used.                    |
| `ORCH_KUBERNETES_SERVER_NAMESPACE`      | Sandbox namespace      | Namespace of the server Pod.                                                   |
| `ORCH_KUBERNETES_SERVER_PORT`           | Runner listener port   | TCP port on the server Pod itself, normally `3443`.                            |
| `ORCH_KUBERNETES_STORAGE_CLASS`         | Cluster default        | StorageClass for the sandbox claims.                                           |
| `ORCH_KUBERNETES_VOLUME_MIB`            | `10240`                | Requested PVC size in MiB per sandbox.                                         |
| `ORCH_KUBERNETES_VOLUME_QUOTA_ENFORCED` | `false`                | Allows per-sandbox disk ceilings when the storage class enforces claim quotas. |
| `ORCH_KUBERNETES_EGRESS_CIDRS`          | Empty                  | Comma-separated IP CIDRs for additional outbound TCP.                          |
| `ORCH_INSTANCE_ID`                      | `default`              | Unique installation label, limited to 63 characters.                           |
| `ORCH_RUNNER_SERVER_URL`                | `wss://server:3443`    | Internal TLS URL as seen from the sandbox Pod.                                 |

The provider applies the starting size of **Settings → Sandboxes → Size**
(the CPU rounded to millicores) as both CPU and memory requests and limits.
Kubernetes has no per-Pod PID resource field. Set the sandbox nodes' kubelet
[`podPidsLimit`](https://kubernetes.io/docs/concepts/policy/pid-limiting/) to
the processes of one sandbox on that page (512 by default). Swap behavior is
also controlled by the kubelet. **Running at once** still limits the number
of active sandboxes in Postgres.

The sandbox Pod uses a shared process namespace so the Pod's pause process
can reap orphaned tool processes. The runner receives shutdown signals directly.

The cluster must support Pod scheduling gates (stable in Kubernetes 1.30),
enforce Kubernetes NetworkPolicy, and have a working ReadWriteOnce storage
provisioner. The image's service user (UID/GID 1001 in the shipped image)
needs write access to the mount. The Pod requests `fsGroup: 1001` for storage
drivers that support it. Use a storage driver that enforces the requested
capacity if a hard workspace size limit is required.

## Network and API permissions

Label the server **Pod template** with `orch.role=server` and
`orch.instance=<ORCH_INSTANCE_ID>`. Use its internal ClusterIP Service in
`ORCH_RUNNER_SERVER_URL` and preserve the Pod's source IP to the server. The
runner uses the same direct HTTPS and WebSocket endpoint; forwarding headers,
ingress proxies and source NAT can prevent address verification. The server
checks the direct socket peer against the IPs of the running sandbox Pod and
verifies the runner token provisioned for that Pod. The Pod receives the public
CA certificate in its environment. To configure that CA or upgrade existing
Pods gradually, see [Runner channel TLS](runner-tls.md).

Each policy denies sandbox ingress and permits egress to the matching server
Pods on the configured port and to `kube-system` DNS Pods labeled
`k8s-app=kube-dns` on UDP/TCP 53. Additional CIDRs permit TCP to those
destinations. For repository access or real agent drivers, add the required
egress through the configured CIDRs or a cluster-managed policy. NetworkPolicy
permissions are additive, and Service translation and node-local traffic
depend on the CNI. Verify the policy in the deployed cluster, including its DNS
path if it uses NodeLocal DNSCache or custom DNS labels. Docker's
`ORCH_SANDBOX_NETWORK` setting applies only to Docker.

Grant the server identity a namespaced Role with the verbs in the example
below. No exec, attach, privileged container or Docker socket is required.
Sandbox Pods disable service account token mounting. The runner token and
credential-sealing key travel in the Pod environment, so restrict Pod reads,
writes and API audit request bodies to trusted infrastructure operators. Use
a namespace where untrusted users cannot create or relabel resources.

## Resetting a sandbox

Resetting a sandbox to a clean image (docs/protocol.md, "Admin sandboxes")
deletes its Pod, NetworkPolicy and workspace PersistentVolumeClaim, then the
provisioning job creates new ones; the agent credential claim is kept. The
role above already allows these calls. A claim whose deletion is still
waiting (a finalizer, a storage driver detaching the volume) is never
reused: creation refuses it as terminating, and the job retries until it is
gone.

## Manual smoke test with kind

Use a disposable cluster and the fake driver. The commands below use the
working tree as the image build context and a dedicated kind context. They
run the application server and a disposable Postgres inside the cluster.

1. Create a cluster with a policy-capable CNI. The example uses
   [Calico on kind](https://docs.tigera.io/calico/latest/getting-started/kubernetes/kind).

   ```sh
   kind create cluster --name orch-e10 --image kindest/node:v1.32.2 --config=- <<'YAML'
   kind: Cluster
   apiVersion: kind.x-k8s.io/v1alpha4
   networking:
     disableDefaultCNI: true
     podSubnet: 192.168.0.0/16
   kubeadmConfigPatches:
     - |
       kind: KubeletConfiguration
       podPidsLimit: 512
   YAML

   kubectl --context kind-orch-e10 apply -f https://raw.githubusercontent.com/projectcalico/calico/v3.30.3/manifests/calico.yaml
   kubectl --context kind-orch-e10 wait --for=condition=Ready nodes --all --timeout=5m
   kubectl --context kind-orch-e10 rollout status -n kube-system deployment/coredns --timeout=5m
   ```

2. Build and load the two application images. The `runtime` target runs the
   fake driver without installing the real agent CLIs.

   ```sh
   docker build -f images/server/Dockerfile -t orch-server:e10 .
   docker build --target runtime -f images/sandbox/Dockerfile -t orch-sandbox:e10 .
   kind load docker-image --name orch-e10 orch-server:e10 orch-sandbox:e10
   ```

3. Deploy the example to the disposable kind cluster. The Postgres password
   below is for this local fixture.

   ```sh
   kubectl --context kind-orch-e10 create namespace orch-e10
   kubectl --context kind-orch-e10 -n orch-e10 apply -f - <<'YAML'
   apiVersion: v1
   kind: ServiceAccount
   metadata:
     name: sandbox-controller
   ---
   apiVersion: rbac.authorization.k8s.io/v1
   kind: Role
   metadata:
     name: sandbox-controller
   rules:
     - apiGroups: ['']
       resources: [pods]
       verbs: [create, get, list, patch, delete]
     - apiGroups: ['']
       resources: [persistentvolumeclaims]
       verbs: [create, get, delete]
     - apiGroups: [networking.k8s.io]
       resources: [networkpolicies]
       verbs: [create, get, delete]
   ---
   apiVersion: rbac.authorization.k8s.io/v1
   kind: RoleBinding
   metadata:
     name: sandbox-controller
   subjects:
     - kind: ServiceAccount
       name: sandbox-controller
       namespace: orch-e10
   roleRef:
     apiGroup: rbac.authorization.k8s.io
     kind: Role
     name: sandbox-controller
   ---
   apiVersion: v1
   kind: Service
   metadata:
     name: postgres
   spec:
     selector: { app: postgres }
     ports:
       - port: 5432
   ---
   apiVersion: apps/v1
   kind: Deployment
   metadata:
     name: postgres
   spec:
     selector:
       matchLabels: { app: postgres }
     template:
       metadata:
         labels: { app: postgres }
       spec:
         containers:
           - name: postgres
             image: postgres:17.12-alpine3.25
             env:
               - { name: POSTGRES_PASSWORD, value: local-kind-only }
             readinessProbe:
               exec:
                 command: [pg_isready, -h, '127.0.0.1']
   YAML
   kubectl --context kind-orch-e10 -n orch-e10 rollout status deployment/postgres --timeout=5m

   openssl rand -base64 32 | tr -d '\n' |
     kubectl --context kind-orch-e10 -n orch-e10 create secret generic runner-settings \
       --from-file=ORCH_ENVIRONMENT_KEY=/dev/stdin

   kubectl --context kind-orch-e10 -n orch-e10 apply -f - <<'YAML'
   apiVersion: v1
   kind: Service
   metadata:
     name: server
   spec:
     selector: { orch.role: server, orch.instance: kind-e10 }
     ports:
       - name: http
         port: 3000
       - name: runner-tls
         port: 3443
   ---
   apiVersion: apps/v1
   kind: Deployment
   metadata:
     name: server
   spec:
     selector:
       matchLabels: { orch.role: server, orch.instance: kind-e10 }
     template:
       metadata:
         labels: { orch.role: server, orch.instance: kind-e10 }
       spec:
         serviceAccountName: sandbox-controller
         containers:
           - name: server
             image: orch-server:e10
             imagePullPolicy: Never
             readinessProbe:
               httpGet: { path: /api/health, port: 3000 }
             envFrom:
               - secretRef: { name: runner-settings }
             env:
               - { name: ORCH_DATABASE_URL, value: 'postgres://postgres:local-kind-only@postgres:5432/postgres' }
               - { name: ORCH_SANDBOX_PROVIDER, value: kubernetes }
               - { name: ORCH_KUBERNETES_NAMESPACE, value: orch-e10 }
               - { name: ORCH_KUBERNETES_VOLUME_MIB, value: '1024' }
               - { name: ORCH_INSTANCE_ID, value: kind-e10 }
               - { name: ORCH_SANDBOX_IMAGE, value: 'orch-sandbox:e10' }
               - { name: ORCH_RUNNER_SERVER_URL, value: 'wss://server.orch-e10.svc.cluster.local:3443' }
   YAML
   kubectl --context kind-orch-e10 -n orch-e10 rollout status deployment/server --timeout=5m
   kubectl --context kind-orch-e10 -n orch-e10 port-forward service/server 3000:3000
   ```

4. Open `http://localhost:3000`, create the admin through first-run setup, and
   start a project-less session with the fake driver. Send a prompt and wait
   for the reply. The successful attach and turn confirm that the runner
   dialed out and that it could write to the mounted workspace.

5. In another terminal, inspect the resources together without displaying the
   Pod's environment.

   ```sh
   kubectl --context kind-orch-e10 -n orch-e10 get pods,pvc,networkpolicy \
     -l orch.instance=kind-e10,orch.role=sandbox
   ```

   Expect one running Pod, one bound claim and one policy. Stop the session,
   then run the same command until only the claim remains. Delete the
   stopped session and check that the claim disappears too.

6. Stop port forwarding and delete the disposable cluster.

   ```sh
   kind delete cluster --name orch-e10
   ```
