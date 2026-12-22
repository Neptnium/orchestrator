# Composer

The composer (SPEC.md "Composer") sends with
Enter (a new line with Shift+Enter, or Enter on touch screens). While a turn
runs a message is queued: prompts waiting for their turn are listed above
the composer (a strip capped at a quarter of the viewport), from the events
(`queuedPrompts`, so they survive a reload), each with a cancel button
(`DELETE /prompts/:commandId`) once the runner has echoed it, and left out
of the conversation until their turn starts (for good when cancelled or
dropped by a crash);
with an empty box the round button stops the turn. The model pill opens
the agent / model / effort picker, fed by `GET /api/drivers` and the
session's own `agent.models` (no model name is written in the app; the
driver of a running session is fixed); it and the approval menu change the
session through `POST /api/sessions/:id/config` (one request at a time, in
the order chosen), shown at once (with a spinner) until
`session.configured` arrives; meanwhile new prompts wait,
so no turn starts under the approval mode being replaced. Files are
attached with `+`, paste or drop, uploaded with progress
(`POST /api/attachments`, 10 files of 25 MiB at most) and sent as
`attachmentIds`; removing an uploaded file deletes it on the server
(`DELETE /api/attachments/:id`); text and files added while a prompt is on
its way stay for the next message. The "New task" dialog uses the same picker and
approval menu.

On a running session the picker also offers the agent options the selected
model advertises (`supportedOptions`): Ultracode as a switch at the end of the
effort submenu, and a footer row with the fast mode toggle and the
auto-compact window (Auto, 200k, 500k, 1M). They change through the same
configure route, as a patch (`agentOptions`), and a model change drops the
options the new model does not take. Forms that only choose a model (New task,
New chat) do not pass `agentOptions`, so the picker shows none.

With queue management enabled by the runner, authors can edit their own
waiting messages. Enter saves the edit, Shift+Enter adds a line, and Escape
closes the editor. Editing keeps the attached files. Any session writer
can drag a handle or focus a row and press Alt+Up or Alt+Down to move it.
Changes appear immediately and reconcile with the session stream. A conflict
rolls back the preview, refreshes the queue, and shows a short status message.
Rows marked Sending… are read-only until the runner echoes them.

## Gallery

`/dev/composer` renders the real composer and pickers in each state shown by
`V2Composer.html`. The app enables the gallery in development and in the
screenshot build. The model list comes from `GET /api/drivers`.
