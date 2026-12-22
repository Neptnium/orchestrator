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
Use a shell timeout of at least five minutes when available. The command can
wait longer for provider retries. If the shell times out, repeat the request
with the same CPU and memory. The command resumes an in-flight request or
reports matching limits already granted within the current policy bounds.

## Ceilings and approval

CPU and memory have three tiers, edited on **Settings → Sandboxes** (the
organization's policy; also shown on **Settings → Policies**):

- `default`: what a new sandbox starts with;
- `autoApproveMax`: a request up to this is granted with no human;
- `approvalMax`: the most a request can get, with approval. Above it, the
  request is refused with a message naming the tier, its value and the scope
  that set it.

The organization's policy sets each tier up to the installation ceiling. An
unset default is the installation's starting size (**Settings → Sandboxes**,
"Server limits"). An unset automatic maximum is the larger of that
starting value and the default. An unset approval maximum is the ceiling.
Each tier is capped by the one above it. The server refuses a policy value above the ceiling: with a ceiling of 4 vCPU,
an automatic maximum of 4 vCPU is accepted whatever the starting value is. An
approval maximum below 0.1 vCPU or 64 MiB is refused, since a resized sandbox
could not wake. Changes apply to new requests at once; granted limits are kept.
Disk and processes have one cap each, since no provider resizes them on a
running sandbox.

## A project's starting size

A project sets one thing about the size: the CPU and memory its new
sandboxes start with (project settings, Sandbox tab, "Size"). An empty field
inherits the workspace's starting size. A value may be lower or higher than
the workspace's, up to the workspace's automatic approval maximum, which is
never above the server's largest sandbox. A higher value is refused with a
message naming that maximum and **Settings → Sandboxes → Size**, where it is
set. When the workspace later lowers its automatic maximum below a project's
saved value, the project's sandboxes start at the maximum: nothing fails, and
the Sandbox tab says which size applies. The project's saved value is kept,
and saving another field keeps it too.

The automatic and approval maximums, the disk and process caps are the
workspace's only: a project no longer sets its own (see "Projects set only
their starting size" in [Upgrading](upgrade.md)). An agent's request in a
session and its approval use the workspace tiers, whatever the project's
starting size.

The tiers used to be set in an instance policy that an organization could only
lower, so a value above the instance's was refused even under the ceiling.
That layer was folded into the organization's policy; see "Organization
policies" in [the protocol](protocol.md).

An agent can give back extra CPU or memory down to the normal starting
allocation under the current policy, with absolute minimums of 0.1 CPU cores
and 64 MiB of memory. Requests below either floor are denied. A request up to
the automatic approval maximum is approved immediately. A request above it,
up to the approval maximum, waits up to five minutes for a session writer
(the owner, invited editors, organization owners) or an organization admin.
The owner receives a notification with a link to the session, where the
timeline card shows the requested limits, both tiers, the agent's reason and
the expiry. The web card accepts approval or denial. Every decision is
recorded in the audit log with the approver.

## The installation's limits

The instance administrator sets the server's limits on **Settings →
Sandboxes**, "Server limits" (tagged "Server administrator"; organization
administrators see them read-only):

- the largest sandbox (the ceiling): the machine's physical limit. Without
  one, the ceiling is the starting size and no sandbox may grow. It cannot
  be saved below the starting size;
- the starting size, used when the organization's policy sets no default;
- the processes one sandbox may run (Docker only);
- the disk of one sandbox, where the provider enforces it (Kubernetes
  with volume quotas);
- how many sandboxes run at once on the server, and under it ("Running at
  once") how many in total, per person and per project, and, under
  Advanced, how many sessions are open in total and per person. These
  limits moved there from the budgets and the policy ([upgrading](upgrade.md),
  "Limits running at once"); empty means no limit;
- when an idle sandbox is suspended, the
  isolation of new sandboxes, and the registries and Dockerfile builds
  projects may use for their image.

Isolation, project images and the caps of processes and disk have one
control each, showing the value in effect: the workspace policy could
refine them (require hardened sandboxes, narrow the registries, forbid
Dockerfile builds, lower a cap) on the former Policies page. A control
says when the policy is what decides it, and saving it makes it the one
setting: the policy's refinement is removed.

These values live in the settings store (`sandboxes.*`,
[installation settings](settings-store.md)), so every server replica reads
the same ones and a change applies without a restart. An installation
upgraded from a release that read `ORCH_SANDBOX_CPUS`,
`ORCH_SANDBOX_MEMORY_MB`, `ORCH_SANDBOX_RESOURCE_MAX`,
`ORCH_SANDBOX_PIDS_LIMIT`, `ORCH_MAX_SANDBOXES`,
`ORCH_SANDBOX_IDLE_STOP_MINUTES`, `ORCH_SANDBOX_PROFILE`,
`ORCH_SANDBOX_ALLOWED_REGISTRIES` and `ORCH_SANDBOX_DOCKERFILE_BUILDS` keeps
its values: the first start imports them, the page shows each as "Imported
from `<variable>`", and the variables are ignored from then on (a start logs a
warning while one still differs). Until that import has succeeded (it can
time out at start-up and is tried again at the next start), each value not
saved on the page keeps coming from its variable, never from the default.

Until the environment cleanup release, keep these variables in place after
the import, or remove them all together. The server still checks them
against each other when it starts (the largest sandbox at least the starting
size, the minimum CPU on Kubernetes, the kubelet PID limit of hardened
Kubernetes sandboxes), even though it no longer uses them: removing only
some of them can make that check fail and stop the start. The server rechecks the approval maximum
at approval and before applying.

## Providers and lifecycle

Docker changes the running container's CPU and memory limits through the
socket proxy. Its memory and swap limits are updated together, keeping swap
disabled. Kubernetes patches CPU and memory requests and limits through
`pods/resize`. The kubelet applies the accepted change asynchronously and may
defer it while the node is short of resources. Check the Pod's resize conditions
and container status to see when the new limits take effect. On clusters where
the resize subresource is unavailable or refuses the change, the request fails
and the existing Pod keeps running. See [Kubernetes container resize](https://kubernetes.io/docs/tasks/configure-pod-container/resize-container-resources/).

An open request keeps its sandbox awake until it is settled. If a request is
still applying 15 minutes after submission, the server marks it failed so new
requests and sleep can proceed.
The session details show the last granted allocation. The next wake on the
existing volume uses those limits within the current CPU and memory floors
and hard maxima. Wake raises a saved grant below a floor to the current
minimum. If a hard cap is below a floor, wake reports the conflict and keeps
the volume available for retry after the cap is raised. A sandbox created before this feature shows its allocation after its
next provisioning or successful resize.
