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

The chat blocks include user bubble with a copy
button, agent text (paragraphs, inline code and file chips, fenced code; no
other Markdown), collapsed tool lines labelled from the tool kind, command
and paths ("Ran sp", "Wrote r5.md +11") that expand to the command block
(long output cut to 12 lines, the link to a truncated output's full text,
exit code and duration), permission card, plan card, files changed card
(its "Review" link appears only when a side panel tab `review` is
registered), notes, error and terminal rows, and the thinking indicator
while a turn runs. Above the composer: the running background tasks
(`TaskStrip`) and "Jump to latest" when content arrived while the user
reads above.
