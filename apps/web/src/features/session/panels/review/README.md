# Review panel

`register.ts` contributes the Review tab of the session side panel
(docs/protocol.md, "Review"; mockups `V2WorkerReview.html`, `V2Panels.html`
"Review summary cards", `V2MobilePanel.html`), with a badge counting the
latest review's comments that wait for "Send to agent".

- **Worker sessions**: "Review controls" (Reviewer, Auto review, and the
  review loop's row: its state, "Trigger review" / "Re-run review" /
  "Cancel", "Archive review"), "Review summary" (the latest run, open:
  facts, summary, delivery line or "Send to agent", comments by file) and
  "Review history" (earlier runs, newest first; archived runs on demand,
  with "Restore").
- **Reviewer sessions**: the worker session it reviews for, and the runs it
  performs.

What a button may do comes from the protocol (`decideReviewRequest`,
`isTerminalReviewRunStatus`, `reviewRunLabel`) through `review-state.ts`;
a request the server would refuse is disabled, its reason as the tooltip,
and each refusal code has its own message (`REVIEW_ERROR_MESSAGES`).

`api.ts` holds the five review routes, the pull request (for its head
commit) and the "Auto review" toggle (`PATCH /api/sessions/:id`).
`use-review-live.ts` folds the stream's `reviews` and `pull-request` frames
(`lib/session-frame-signal.ts`, shared with the Info panel) into the
queries, which the panel reads again when it opens (frames are not
replayed); `use-review-actions.ts`
changes one run optimistically and undoes that run alone when the server
refuses. A server without the routes (404, 501) gets "Reviews are not
available"; a missing pull request route leaves the head commit unknown,
and the server's `already_reviewed` then turns the button into "Re-run
review".

A comment's file opens in the Files tab (`../files/files-view.ts`) when
that tab is registered. Fixtures, one scenario per state, live in
`test/fixtures/v2/session/panels/review/` (`reviewScenario` mock option).
