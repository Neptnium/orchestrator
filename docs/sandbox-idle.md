# Idle sandboxes

Set `ORCH_SANDBOX_IDLE_STOP_MINUTES` on each server to enable idle stops
by default. The project General settings can override the timeout, disable
it with zero, or inherit the instance value. The default is off.

The Postgres monitor considers a sandbox once its runner advertises sleep
support and its only live session is ready. A turn waiting for permission
keeps the session busy. An open project script or an unsettled runner command
also prevents sleep. Recovery and terminal events close any scripts that
were still running, as they do in the timeline. The idle clock uses the most
recent session event projection, command creation, runner connection,
authenticated workspace read, browser command, or dev-server preview request.
A live browser viewer or an authorized preview stream renews a short
Postgres lease. Replicas share the preview write throttle, so a burst of
requests renews the lease once per five seconds. The passive Git badge does
not change the idle clock or wake a sandbox when the conversation opens. The
sweep uses indexed checks for recent commands, pending work, and script events.

The runner checks its local queue and active work before closing the driver
and flushing events. The server waits for the runner's sleep event in
Postgres and then removes compute. Workspace files, runner state, and
conversation IDs survive. Docker requires the original named volume and
Kubernetes requires the original claim. An absent volume surfaces as a wake
failure.

Messages and commands, including those from automations and the orchestrator,
request wake through the existing outbox. Access to Files or Browser also
records wake demand. The monitor claims sandbox rows with `SKIP LOCKED` so it can move past work
another replica is handling. Sandbox row and runner-token locks serialize
lifecycle changes. A message accepted during the drain stays pending until
a new generation has restored the agent conversation. A failed wake retains
the workspace and the pending input. A new message or workspace request can
request another attempt. The [sandbox image compatibility check](protocol.md#sandbox-image-compatibility)
applies to the replacement compute. An incompatible image or a refused wake
runner surfaces as a retryable wake failure in session details.

The workspace volume holds the driver conversation ID and the runner's replay
watermark. Claude Code uses ACP session load, Codex uses app-server thread
resume, and the fake driver can recall a saved value across processes. A CLI
sign-in continues to use its original mounted account home. Projects keep
their existing sandbox admission limit while a session sleeps.

If the workspace survives but the runner loses its buffer, the replacement
runner can receive the recovery attach during wake. The recovery marker stays
visible in the timeline, and the runner starts a fresh conversation from the
retained workspace. See [Backup and recovery](backup-recovery.md).

A sandbox that received [new CPU or memory limits](sandbox-resources.md)
retains the grant when it wakes on the workspace volume.
