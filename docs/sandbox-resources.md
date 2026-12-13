# Sandbox resource requests

A running agent can read the sandbox's granted CPU and memory and request a
different allocation. Both flags specify the desired totals.

```sh
orch-resources status
orch-resources request --cpu 4 --memory 8GiB --reason "Build the native dependencies"
```

CPU is expressed in cores, with up to three decimal places. Memory accepts
bytes or the units KiB, MiB, GiB, KB, MB and GB. The request command waits for a
decision and prints its outcome and the sandbox's granted limits. Exit status
0 means the request was approved. Denial, expiry and provider failure exit 1.

## Ceilings and approval

The automatic approval ceiling is the lowest applicable CPU value and the
lowest applicable memory value in the instance defaults, organization policy
and project settings. Unset instance policy fields use the installation's
starting limits. The instance policy can set a higher ceiling so compute starts
small and grows automatically when needed. The organization and project policy
fields also cap the starting allocation.

An agent can give back extra memory down to the normal starting allocation
under the current policy, with an absolute minimum of 64 MiB. Requests below
this floor are denied. A request that meets the floor and fits within both
ceilings is approved immediately. A request over either ceiling waits up to
five minutes for the current session owner. The
owner receives a notification with a link to the session, where the timeline
card shows the requested limits, the agent's reason and the expiry. The web
card accepts approval or denial. Every decision is recorded in the audit log.

Set `ORCH_SANDBOX_RESOURCE_MAX` to a JSON object such as
`{"cpus":8,"memoryBytes":17179869184}` to allow live requests up to a hard
instance maximum. Set `sandbox.resourceMax` to the equivalent object for Helm.
Without that setting, the hard maximum equals the installation's starting CPU
and memory values. The maximum applies even to requests approved by the owner.
Configure the same maximum on each server replica.

## Providers and lifecycle

Docker changes the running container's CPU and memory limits through the
socket proxy. Its memory and swap limits are updated together, keeping swap
disabled. Kubernetes patches CPU and memory requests and limits through
`pods/resize`. The kubelet applies the accepted change asynchronously and may
defer it while the node is short of resources. Check the Pod's resize conditions
and container status to see when the new limits take effect. On clusters where
the resize subresource is unavailable or refuses the change, the request fails
and the existing Pod keeps running. See [Kubernetes container resize](https://kubernetes.io/docs/tasks/configure-pod-container/resize-container-resources/).

An open request keeps its sandbox awake until it is settled.
The session details show the last granted allocation. The next wake on the
existing volume uses those limits within the current memory floor and hard
maximum. Wake raises a saved memory grant below the floor to the current
minimum. A sandbox created before this feature shows its allocation after its
next provisioning or successful resize.
