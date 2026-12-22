# Project settings

The project settings modal (docs/design/v2/SPEC.md "Modal (project
settings)", mockups `preview/V2Settings-*.html`; docs/protocol.md "Project
settings"): eight tabs (ST9 regrouped twelve): General, Repositories,
Access, Agents (with MCP servers and Cues), Sandbox (with the setup and
cleanup scripts), Environment, Memory and Integrations (issue tracker, chat
notifications, webhooks).

## Opening it

- The URL holds it: `?settings=<projectId>&settingsTab=<tab>` on whatever
  page is behind (`settings-url.ts`), so a tab can be linked and survives a
  reload. Without `settingsTab`, desktop shows General and phones show the
  navigation screen. An old tab id (`LEGACY_SETTINGS_TABS`: scripts, mcp,
  cues, notifications, issue-tracker, webhooks) opens the tab that now
  holds it, and the host rewrites the URL to it.
- A merged tab renders the old tab components inside one `TabScroll`; a
  nested `TabScroll` is a plain block (`useInsideTabScroll`).
- `SettingsHost` (a dialog host, `register.ts`) reads the URL. Opening
  pushes a history entry, switching tabs replaces it, and closing goes back
  to the entry before (or drops the parameters when the page was loaded with
  them).
- The "Project settings" entry of a project row's menu calls
  `openProjectSettings(projectId, tab?)` (`open-request.ts`). Project viewers
  can open the dialog and see a read-only summary on the General tab.

## Behaviour

- Focus is trapped in the modal; Escape, the close button and the veil close
  it, and focus goes back to the element that opened it. Escape inside an
  open editor only cancels that editor.
- Unsaved edits register with `useUnsavedChanges` (`unsaved-changes.ts`).
  A navigation that would drop them (closing, another tab, Back, a link
  behind, a reload) asks first (`useBlocker` in `SettingsHost`).
- General, Agents and Scripts share a save queue for each project. The
  active save updates the projects feature's queries so the sidebar follows.
  The server's answer or the rollback updates the queries before the next
  save starts (`project-patch.ts`). The forms show the server's 400 message when
  `settings` or `defaultBranchAuto` writes are unavailable. The response
  check also detects older servers that acknowledged those writes without
  applying them.
- Agents: choices come from `GET /api/drivers`; changing the driver or the
  model resets what belongs to it with the protocol's `resolveSessionAgent`;
  "Default" is `null`. A role's pickers are disabled while its whole-role save
  is pending. A 422 `AgentSettingsApiError` shows each problem on the field
  it names.
- Scripts: Setup and Cleanup drafts are kept side by side and saved together
  with "Save changes"; the protocol's list schemas check every limit before
  the server would (`script-draft.ts`). A step moves by dragging its handle,
  or with the arrow keys, Home and End on it.
- Environment: values are write-only. A value field is never prefilled; the
  value is sent with a plain request (not as mutation variables, which the
  query client keeps), cleared as soon as it is sent, and never put in the
  URL, storage or a log. "Paste .env" reads the text with `parseDotEnv` and
  reports skipped lines by number only. A server without an encryption key
  answers 409 `encryption_key_missing`; the form then shows how to set the
  key (`EncryptionKeyHelp`, also used by the Source control page; the
  plain-text version for request errors is in `encryption-key.ts`).
- Cues: list, create, edit and delete; the row's play button sends the cue
  to a live session of the project.
- Inherited fields (`ui/InheritedField`, sources in `inherited.ts`): the
  sandbox starting size (CPU and memory, the only size a project sets) falls
  back to the workspace's (read with `organizationPolicyQuery`, resolved by
  `inheritedSandboxSize` as the server does, linked to Settings › Sandboxes ›
  Size). A project may set it lower or higher, up to the workspace's
  automatic approval maximum, which the tab names; above it the save is
  refused, and a saved value above a lowered maximum gets a note saying
  which size applies. The idle stop and the image fall back to the
  server's configuration, which the app cannot read, so they name it. A set value
  shows "Reset to inherited". The Environment tab links the organization's
  variables to Settings › Organization › Secrets.
- Routes a server does not have yet (404) show "This server does not … yet"
  instead of an error.

Tests use `test/fixtures/v2/project-settings/server.ts`, a stateful
stand-in for the project routes, and the fixtures' scenarios
(`projectSettings.environment`, `projectSettings.cues`).
Settings screenshots opt into the populated `sampleProject` in both the
mock project routes and the project stream.
