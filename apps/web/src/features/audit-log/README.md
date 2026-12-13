# Audit log

The instance settings page "Audit log" (`/settings/audit-log`,
`AUDIT_LOG_SETTINGS_PAGE_PATH`; docs/protocol.md "Audit log"): the
security-relevant actions of the server, newest first, for admins. There is
no mockup; it uses the instance settings frame (`InstanceSettingsLayout`,
shared with "Source control" and "Single sign-on"), and its table is derived from SPEC.md's
settings rows: hairline rows, 13px secondary text, 12px meta lines, mono ids
and addresses, the outcome as a dot and a word in its status colour.

## Filters

All of them live in the page's URL (`validateAuditLogSearch`, lenient: a
value this client does not accept reads as absent), so a filtered view can
be reloaded or shared:

- **From** and **To**: local calendar days, the last one included. The API
  gets the instants they start and end at (`auditFilterOf`). A reversed
  range is said under "To" and its end is not sent.
- **Action**, **Outcome** and **Actor** (a kind: people, system, runners,
  anonymous): native selects, so the browser's own list stays accessible.
- **One actor or one target**: picked from the table (the actor's name, the
  target's kind and short id are buttons), shown as removable chips.

Each change is an update of the current filters (`onSearch(current => …)`),
so two changes made before the URL moves both apply.

## Table and export

Columns: time (local, its ISO instant in `dateTime`), actor, action with
its details (`key: value` pairs), target, outcome, source (address and user
agent). An action or target kind of a newer server is shown by its code.
"Load older events" follows the API's cursor, 50 events at a time.

"CSV" and "JSON lines" are plain download links to
`GET /api/audit/events/export` with the same filters: the login cookie goes
with them and the file never passes through the page. The server records
each export.

## States

Not an admin (`Me.admin` false, or a 403): a notice, and the list is not
requested. A server without the audit log (its own 404): a notice. Any
other error: a notice with "Try again".

Tests use the mock route of `test/fixtures/v2/audit-log/` (scenarios:
`auditEvents`, `auditLogState`).
