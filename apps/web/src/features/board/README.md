# Board

The project board lives at `/projects/$projectId/board`. It follows the
project stream and falls back to the polled session list while the stream
is unavailable. Desktop uses columns and phones use stage tabs. The board
also owns the card states, search, and move rules.

`register.ts` contributes the route. `shots.ts` covers the sample project,
search, the empty board, card states, and phone tabs. Board-specific projects
and snapshots live in `test/fixtures/v2/board/`.
