# Timeline

The timeline is a pure, incremental fold of the event list
(`fold.ts`, docs/protocol.md "Rich timeline"):
new events are folded onto the previous result and only the items they
change are replaced, so the memoized rows (`TimelineRow`) of a long session
are not redrawn on every delta. A log without rich-timeline data folds as
before the rich timeline (one line per tool call, a "Worked for" line after
each turn). A rich log groups the consecutive tool calls of a turn ("Ran 3
tool calls"), heads each completed turn with "Worked for 52s", which folds
its steps (calls, reasoning, intermediate messages) and leaves its plan,
errors, last message and files changed visible, and adds the plan card and
the files changed card.

A plan is what the agent last sent (docs/protocol.md, "Plan card"), and
nothing updates it once its turn ended (completed with any stop reason,
replaced by another turn, or the session ended; a plan reported between
turns ends with the session). The fold then marks it `ended`, as it marks
the turn's running tool calls `interrupted` and its pending permission
requests `abandoned`, and the plan card draws a step left `in_progress` as
not finished: the pending look, no spinner, no current step, "Not finished"
for screen readers. The header keeps the protocol's count.

The chat blocks include user bubble with a copy
button, chat Markdown (the shared renderer of `../markdown`, in its `chat` profile: GitHub-flavoured, with workspace file chips, and never an image or anything else fetched from an address the text chose), collapsed tool lines labelled from the tool kind, command
and paths ("Ran sp", "Wrote r5.md +11") that expand to the command block
(long output cut to 12 lines, the link to a truncated output's full text,
exit code and duration), permission card, plan card, files changed card
(its "Review" link appears only when a side panel tab `review` is
registered), notes, error and terminal rows, and the thinking indicator
while a turn runs. Above the composer: the running background tasks
(`TaskStrip`) and "Jump to latest" when content arrived while the user
reads above.

Other features add blocks through `ShellExtensions.chatBlocks`
(`chat-blocks.ts`): a prompt whose source a block claims is drawn by that
block instead of the user's bubble (the orchestrator's messages), rows a
block derives from the events are merged among the items by seq (the
orchestrator's "Spawned N agents") and keep their identity while their
data does not change, and a block may label the tool calls it knows.
`AgentText` is that renderer's `chat` profile; it takes a `lead` drawn before the first paragraph (an author).
