# Info tab

The first tab of the session side panel (`docs/design/v2/preview/V2WorkerInfo.html`,
`V2Panels.html`, `V2MobilePanel.html`). Registered by `register.ts` with
`fill: true`: the tab scrolls by itself so the account stays pinned at the
bottom of the inline panel.

| Section          | Data                                                                                          | Live through                                        |
| ---------------- | --------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| Pull request     | `GET /api/sessions/:id/pull-request` (`PullRequestDetail`), else `SessionSummary.pullRequest` | the stream's `pull-request` frames                  |
| Commits row      | the DTO's commits and line counts, else the `branch.pushed` events                            | frames, events                                      |
| Session controls | `SessionSummary.automation`, changed with `PATCH /api/sessions/:id` `{ automation }`          | `status` frames                                     |
| Activity         | `sessionActivityEntries(events, session)`                                                     | the page's events (`lib/session-events-context.ts`) |
| Account, usage   | `GET /api/usage` and the session's last `usage.updated`, whichever is newer                   | `usage.updated` events                              |
| Session          | the session's facts, Stop and Delete                                                          | `status` frames                                     |

Labels, colour families and percentages come from the protocol:
`BOARD_STATE_INFO`, `deriveBoardPlacement` (which problem an automatic fix
addresses), `mergeReadiness`, `decidingReviews`, `SESSION_AUTOMATION_INFO`,
`sessionActivityEntries`, `usageMeterView` and `usageWindowLabel`. The pure
parts are `pull-request-view.ts` (status rows) and `usage-view.ts` (meter
rows, the pace sentence, the shared tick line).

- **Pull request.** Open: checks (hidden without checks), review (hidden when
  no review is needed), merge row. Draft: checks and merge. Merged or closed:
  the merge row. A running automatic fix shows on the row it addresses
  ("Fixing CI failures", "Resolving conflicts", "Addressing review").
  "View review details" switches to the side panel tab `review` when one is
  registered, and is not drawn otherwise. 404 reads as "no pull request"
  (also from a server without the route); a `not_configured` error says that
  no git host follows the repository and disables the toggles.
- **Toggles.** Optimistic: the switch shows the new value while saving and
  stays focusable; an error, or an answer that kept the old value (a server
  that ignores `automation`), puts the server's value back with the reason.
  Disabled with a reason for archived sessions, without git host, and for
  sessions that are not a project's workers. The answer replaces the cached session unless the cache holds a newer
  snapshot (`updatedAt`): an older answer (another save of the same toggle,
  an archive or a `status` frame that came first) changes nothing.
- **Usage.** One meter per reported window and model; "unknown" without a
  percentage; expired readings hidden. The tick's label is written once under
  the meters when they share it, with the reset time on phones. One sentence
  at most: limit reached, red ("Big prompts may be cut off until …"), else
  the earliest limit before the reset at the current pace. The pinned account takes at most 45 % of the inline
  panel; past that its meter list scrolls. A driver can have several accounts: the
  session's own reading names its account, and only that account's report
  can replace it; before that reading, the report the session made, else
  the driver's only one (with several, none is picked).
- **Layouts.** Inline (`useShellLayout().panelInline`): branch line above the
  card, author line, account pinned at the bottom. Sheet: head → base in the
  card, no author line, no merge row while it only says "Checking merge
  readiness", a "Usage" section after the controls.
- **Nothing polls.** The pull request is read each time the tab opens (the
  stream's frames are not replayed, so one sent while the panel was closed
  would otherwise be lost) and then follows the frames; the usage is read
  when the tab opens and on window focus once stale. The toggles and the
  activity need no read of their own: the session page, always mounted,
  keeps the session (`status` frames) and its events. Once the
  session has ended, the page closes its stream: while the tab shows the
  ended session it opens one of its own from the last seq (snapshot frames
  only, no replay), which keeps the pull request and the session (an
  archive after the merge) current (`use-snapshots-after-end.ts`). A
  `pull-request: null` frame leaves a read in flight to say whether a git
  host follows the repository. When a read fails while
  something is known (an earlier read, the summary), the tab keeps it and
  says "Showing the last known state" with "Try again".

Fixtures: `test/fixtures/v2/session/panels/info/`: two own copies of
speed-trap (with its git history, toggles and PR #95; and before its first
push, without pull request), the `infoPullRequest` / `infoUsage` scenarios of
`MockApiOptions`, and the usage reports. The pull request route answers only
those two sessions: the Review panel fixtures answer it for the shared
samples. Screenshots: `shots.ts`.
