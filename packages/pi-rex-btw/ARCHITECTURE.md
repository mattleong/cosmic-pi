# Architecture

`pi-rex-btw` opens a new blank Pi side session in a Rex pane for each `/btw`. It keeps no links,
saves no child sessions, and never closes panes.

## Ownership and boundaries

- [Extension](src/extension.ts) registers the command and the child's parent reference, and owns
  the per-session runtime slot. The command uses the shared registration, so `/btw help` shows the
  overview and opens nothing; any other text becomes the side question. It captures the model,
  thinking level, and parent session when the command runs, and only notifies the session that
  issued the command.
- [BTW service](src/btw.ts) serializes commands and keeps an in-memory stack of confirmed BTW
  pane IDs so later panes stack beside the newest one still open.
- [Rex client](src/rex.ts) owns the CLI transport: fixed argument arrays, an allowlisted
  environment, deadlines, output bounds, Schema decoding, and failure classification.
- [Launch policy](src/launch.ts) is pure: child arguments, split direction, input admission, and
  the parent-reference note.
- [Parent reference](src/parent-reference.ts) runs in the child. Before each run it rechecks the
  marker flags and the parent file and sets or clears its system-prompt section.
- [Parent conversation](src/parent/application.ts) runs in the child too. A child launched with a
  parent reference gets a session runtime and the `parent_conversation` tool; every BTW child
  keeps a one-line orientation widget above the editor, which a later notice can't replace. The
  [reader](src/parent/reader.ts) opens the parent file without following a final link and reads
  blocks backwards through at most its last 16 MiB. The [transcript](src/parent/transcript.ts)
  scanner rejoins split JSONL lines before decoding with Schema, skips malformed lines, and
  follows the newest entry's parent chain. It stops the read at the session's start, a compaction,
  the first message beyond the requested count (default 15, at most 50), or the result's character
  budget. Exhausting the read window without a message or summary is a read failure, not
  evidence of an empty conversation. Results render through the code-preview shell.

## Lifecycle

Session start inside Rex (`REX_BLOCK` set) creates the runtime; elsewhere no runtime exists and
`/btw` explains that it needs a Rex pane. The client scopes each call to the session that currently
holds the caller pane, using its block ID so the command follows the caller if its tab moves.
Shutdown disposes the runtime and forgets the pane IDs; panes and their Pi processes stay with
the user.

Replay registers at factory time, anchored to `/btw`. Only when the parent flags decode does
session start create a parent-conversation runtime, load trusted preview settings and import
the tool, reader and renderers. Activation registers the tool and publishes its replay renderer.
Shutdown retires replay and disposes that runtime.

## Critical invariants

- A split that may have run is never retried. Only Rex's `block target "…" not found` reply, which
  it sends before creating anything, lets the service discard that pane and try the previous
  one. It splits the caller only when no remembered pane remains.
- Child arguments are passed positionally. The interactive-shell wrapper (`exec "$0" "$@"`) never
  reparses them, and a prompt beginning with `@` is kept from being read as a file attachment.
- The child loads this package with `-e` because Pi rejects unregistered flags; Pi skips the copy
  when settings also load it.
- The parent reference conveys a path only. The child reads the transcript through the read-only
  `parent_conversation` tool or, for history beyond its limits, other read-only tools. Nothing is
  imported, synchronized, or sent back to the parent.

[Launch tests](tests/launch.test.ts), [placement tests](tests/btw.test.ts),
[Rex client tests](tests/rex.test.ts), [parent-reference tests](tests/parent-reference.test.ts), and
[parent-conversation tests](tests/parent-conversation.test.ts) protect these boundaries.
