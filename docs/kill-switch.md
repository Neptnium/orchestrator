# Organization kill switch

One control that stops every agent of an organization at once (a leaked key,
a runaway automation, a prompt injection), and keeps them stopped until an
admin lifts it.

## Who

- Organization owners and admins, and the instance admin in any
  organization, engage and lift it (`members.manage`). They see a red
  "Kill switch" button in the top bar.
- Every member reads it (`organization.read`) and sees the banner while it is
  on.

## Engaging

`POST /api/organizations/:id/kill-switch` with
`{ "confirmName": "<organization name>", "reason": "<optional, 500 characters>" }`.
The typed name must match the organization's name (trimmed), or the server
answers 400 `confirmation_mismatch`. One transaction stores the switch (who,
when, reason) in `organization_kill_switches` and records the
`organization.kill_switch.engage` audit event with the counts it is about to
stop. Engaging an engaged switch changes nothing (idempotent, no new audit
event).

Then the sweep (`KillSwitchService`, on boot and every 5 s while a switch is
engaged):

1. Interrupts every running turn of the organization (a `session.cancel`
   command per session with a running turn or a pending permission; sent
   again after 30 s if the turn is still running).
2. Suspends every live sandbox of the organization, keeping its volume (the
   same suspension as a server shutdown), in four slots shared by all
   organizations: a pass starts suspensions without waiting for them, and each
   one that ends starts a new pass, so one slow provider stop holds only its
   own slot. A sandbox whose turn was just
   interrupted gets 15 s to record a clean end of turn first.
3. Records `settled_at` once nothing is left running, counting compute whose
   stop or cleanup is unfinished (a suspension whose provider stop is pending,
   a sandbox still `stopping`, a failed start or wake awaiting cleanup). The API reports
   `settling: true` until then.

Each cancel and each suspension checks, in its own transaction, that the
engagement it acts for is still on; a lift waits for one in flight and stops
the rest.

Because the state lives in Postgres and the sweep rereads it, a server that
restarts in the middle finishes the job on boot, and work that slipped past
admission just before the switch committed is stopped on the next pass.

`GET /api/organizations/:id/kill-switch/impact` returns what engaging would
stop now (running turns, live sandboxes, active automations), for the
confirmation dialog.

## While it is on

Every refusal says "Stopped by <admin> at <time UTC>: <reason>" with `code`
`kill_switch_engaged`:

- Turn admission answers 409: the runner keeps the prompt in its queue and
  asks again, so nothing is lost and the prompt runs once agents resume and
  its sandbox wakes.
- Session creation answers 429, joins of a shared sandbox included
  (`shareSandboxWithSessionId`). Automation runs launch through session
  creation, so scheduled, event and manual runs are recorded as failed with
  the same message; automation schedules themselves are left untouched.
- Sandbox wakes are refused: the sandbox goes to `wake_failed` with the
  message as its reason.

## Lifting

`DELETE /api/organizations/:id/kill-switch` records who lifted it and the
`organization.kill_switch.lift` audit event. Idempotent. Nothing restarts by
itself: in the lift's transaction every suspended sandbox of the organization
(asleep, failed to wake or going to sleep, provider cleanup pending or not)
gets a wake hold (`kill_switch_wake_holds`, cutoff = the lift). `queueWake`
checks it first (`wakeHeldByKillSwitch`): the sandbox wakes only for a
command or an access newer than the lift, which releases the hold. Work
queued while agents were stopped, and sandbox-wide accesses recorded then,
wait for someone to resume the session (opening or prompting it); its queued
prompts start once it is awake.
