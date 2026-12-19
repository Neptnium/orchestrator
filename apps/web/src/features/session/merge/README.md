# Merging a pull request

- `MergeControl.tsx`: the merge split button of a session's open pull
  request (Info panel today; the pull request view later). Writers merge
  with the project's default method or one picked in the menu; readers get
  "Request merge". Disabled with `mergeReadiness`'s explanation while the
  pull request cannot merge. Look and behaviour follow agent-orchestrator's
  `PRActions.tsx`.
- `MergeRequestCard.tsx`: a merge request in the timeline (anchored by
  `afterSeq`, like resource requests), with Approve and Decline (a reason).
- `api.ts`: the routes of docs/protocol.md, "Merging a pull request".
- Fixtures: `test/fixtures/v2/session/merge/`; shots: `shots.ts`.
