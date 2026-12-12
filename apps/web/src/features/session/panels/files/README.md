# Files panel

`register.ts` contributes the Files tab, its changed-files badge, and the
filter toolbar. The tree is loaded a directory at a time. The tab also
shows text or binary previews, git marks, and the repository footer.
`use-workspace-refresh.ts` refreshes workspace queries after relevant
session events and runner reconnections.

`shots.ts` covers the tree, previews, long names, and empty and error
states on desktop and phones. Workspace data and mock routes live in
`test/fixtures/v2/session/panels/files/`.
