# Architecture

`pi-intercom` lets the main agents of live Pi sessions owned by the same OS user on one machine
reach each other. Each reachable session runtime publishes a private registry record naming its
socket and token; other sessions discover peers by listing those records and message them over
that socket. There is no mailbox: a message is delivered when it is sent or refused. Messaging
among the agents of one session belongs to pi-subagents' `agent_*` tools.

## Ownership and boundaries

- [Entrypoint](src/extension.ts) checks the child marker through core\'s dependency-free environment subpath before loading the application. Root loading still awaits factory registration, including replay.
- [Application](src/application.ts) registers Pi events, the inbound message renderer, the
  `/intercom` command, and replay at factory time, owns the session-runtime slot, and registers
  the tools once a runtime is active. [Layer composition](src/layer.ts) supplies the registry and
  session services.
- [Host session](src/boundary/host-session.ts) decides whether a session is reachable and
  captures its identity: only `tui` and `rpc` sessions register. Subagent child processes,
  recognized by core's `isSubagentChildProcess`, register no handlers, tools, or commands at all.
- [Session service](src/session/service.ts) owns this runtime's record and listener from startup
  to disposal: a fresh 128-bit instance and 256-bit token per runtime, writes serialized behind
  one permit, and removal at disposal.
- [Server](src/transport/server.ts), [client](src/transport/client.ts), and
  [protocol](src/transport/protocol.ts) carry the RPCs between runtimes;
  [handshake](src/transport/handshake.ts) holds the token proofs and
  [connections](src/transport/connections.ts) bounds and orders what each peer connection may do.
  The server delegates every authenticated request to the injected `IntercomInbound` handler;
  [host inbound](src/boundary/host-inbound.ts) answers from the live host session.
- [Delivery](src/delivery.ts) owns how an inbound message reaches the session: the shared session
  wake, the receive switch, and the message frame.
- [Tools](src/tools/register.ts) give main agents `session_list`, `session_send`, and
  `session_read`; [sessions](src/tools/sessions.ts) resolves peers from the registry and calls them
  through the client. [Command](src/command.ts) is `/intercom list` and `/intercom receive`.
- [Registry store](src/registry/store.ts) owns `<agentDir>/intercom` and this user's fallback
  socket namespace: private directories, atomic record replacement, listing, socket path
  reservation, and the sweep of dead owners. [Private files](src/registry/private-files.ts) are
  its no-follow file operations, built on core's shared private-file mechanism. [Schema](src/registry/schema.ts) describes the record and the
  fallback socket owner record.

## Registry

Records live at `<agentDir>/intercom/sessions/<instance>.json`. The managed directories,
`intercom`, `sessions`, and `s`, must be real directories of this user, never links; they are
created 0700 and tightened to 0700 when they already exist, and anything else fails the operation.
Records are 0600. A record is written to an exclusively created, no-follow temporary file, synced,
and committed by rename; nothing fallible follows the rename, and an uncommitted temporary file is
removed. Each record has exactly one writer, the runtime that generated its instance.

Session start reserves the socket path, writes the record, and then listens, so a crash after
binding leaves a record naming the socket for a later sweep. It then sweeps dead owners in the
background: startup doesn't wait for the sweep, which a peer that never answers would hold for the
`Describe` deadline, and disposal interrupts it. A name change
rewrites the record. Disposal closes the listener and removes its socket, then removes the
record while holding the write permit and retires the runtime, so a rewrite in progress finishes
first and none can follow. Replacing a session disposes the old runtime before the new one
registers under a new instance and token.

Listing reads up to 1,024 `<instance>.json` files without following links and skips, without
removing, files that are links, not regular, another user's, readable by others, oversized,
unreadable, malformed, or name another instance; it reports them with a reason. Files removed
after the directory read are skipped silently.

## Sweep and liveness

The sweep first describes each record's session under the short `Describe` deadline; a session
that answers, even with a refusal, is live, and so is its fallback socket directory. Owner
liveness can spawn `ps`, so it is checked only for an owner whose session didn't answer, and not
once the sweep's time budget has passed. An owner is dead only on positive
evidence from core's non-blocking `probeProcessLiveness`: the PID is gone, or a live PID started at a different
time. Unknown liveness, including a record without a comparable start identity, keeps the record. A dead record is claimed by renaming it to a
tombstone, so one concurrent sweeper retires it; the tombstone is read back and removed only when
it is still the record judged dead, together with its socket in the shared socket directory.
Otherwise it goes back unless its owner already wrote a new one. Each record claim runs with its
check and restore or removal uninterruptibly. If socket cleanup fails, the tombstone remains
as evidence for retry. A tombstone left behind is
removed only when it decodes to a dead owner or holds an abandoned undecodable record. A record
file that doesn't decode is retired the same way, by a claim checked to have moved the same
unchanged file. When the file still names a `pid` and `started`, only positive evidence that
this owner is dead retires it, since a live owner rewrites its record only at start and on a name
change; one naming no owner is retired once nothing changed it for a day. A tombstone that doesn't
decode follows the same rule. One that is unsafe or unreadable is never touched. Each sweep examines a bounded number of records and
directories for at most two seconds, cutting off any probe still running then, and asks about at
most eight owners at once; the next sweep continues.

## Socket paths

The socket is `<agentDir>/intercom/s/<instance>.sock` when that path is at most 100 bytes, which
fits the macOS and Linux `sun_path` limits. Otherwise it is `intercom.sock` in a new 0700
directory named for the instance inside `<fallbackRoot>/pi-intercom-<uid>`, this user's private
namespace (`/tmp` in a live session), beside a 0600 owner record; disposal removes the socket, the
owner record, and then the emptied directory. A namespace that is a link or another user's
directory is refused, so another user can at most deny the fallback.

Sweeps look only inside this user's namespace, never at other names in `/tmp`. A directory there
is reclaimed only when it is a real directory of this user named for an instance and either its
owner record, read without following links and bounded in size, names that instance and a dead
owner, or it has no owner record and nothing in it changed for a day. The sweep rechecks the
same directory and owner evidence after the liveness probe and after renaming the directory
to a tombstone. This keeps process probes interruptible and within budget. A later sweep can
resume interrupted cleanup from the tombstone. Clearing
removes only the socket, the owner record (last), and its temporary writes, and leaves the
directory when anything else is in it. The runtime reserves only the path: a generated socket
name is not ownership of a file.

## Transport

Each runtime serves effect/rpc over its own Unix socket with newline-delimited JSON framing from
core: every frame, complete or buffered, is bounded, and an oversized frame closes the peer. The
socket is made 0600 as soon as it is bound. `Describe` returns the session's identity and idle or
busy state, `Deliver` hands a message to the handler and returns its disposition, and `ReadLast`
returns the latest assistant text.

Both ends prove they hold the token from the target's record before anything else crosses the
connection, and the token itself never does. The client opens with `Hello` and a fresh 256-bit
challenge; the server answers with its own challenge and an HMAC-SHA-256 under the token over
both challenges for the server role. Only when that proof checks does the client send
`Authenticate` with the HMAC for the client role; the server then admits `Describe`, `Deliver`, and
`ReadLast` on that connection alone. A listener that doesn't hold the token, such as a stale or
foreign listener at the recorded path, learns no token and no request, and its answers are
rejected. A failed client proof is refused as unauthorized and the connection admits nothing more; a
connection closed while a handshake step awaits its proof never advances.
The client never reconnects, so every request and answer travels on the authenticated
connection. Application frames after the handshake aren't authenticated, so an active relay of
the same user between the two ends could read or alter them; the handshake stops impostor
listeners, not relays. Trusted private ancestor directories are assumed. Same-user processes can
read records, so this authenticates a runtime, not a user; see Delivery for what the sender
identity means.

The server bounds what peers can hold: at most 32 connections, a 2-second deadline to
authenticate, a 10-second idle deadline, four requests in flight per connection, and a bounded
write backlog; it handles at most 64 requests at once across all peers. A request out of
handshake order, over a bound, or malformed closes its connection. Disposal first turns away
connections as they arrive, then waits at most 250 ms in all for requests in flight to answer and
each connection's answers to reach its peer, and only then stops the server and the connections.
A refusal already decided, such as a retired runtime's `session_unavailable`, therefore reaches
its caller instead of a `disconnected` that would leave the outcome uncertain; a request still
unanswered at the bound is cut off as before.

A listen never takes over a bound path. Each client call opens its own connection under a
deadline and fails with a typed reason: unreachable (no listener, or the connection failed before
the request went out), unresponsive (the deadline passed before the request went out),
unauthorized, disconnected (the connection ended before the answer), timeout, or protocol. Only
unreachable, unresponsive, and unauthorized prove the recipient handled nothing;
after any other failure a `Deliver` may have been delivered. Host reads run only while the runtime
still holds the session slot, in the same synchronous callback; a retired runtime answers
`session_unavailable`. Telemetry stays free of message text, tokens, paths, and identities: RPC
tracing is off on both ends, and delivery logs carry only the disposition or refusal code.

## Delivery

An inbound message passes, in one synchronous host callback: the runtime still holds the session
slot and the session is not closing (else `session_unavailable`), and receiving is on
(`session_receive_disabled`). Closing starts at `session_before_switch`, `session_before_fork`, or
`session_shutdown`, as core's wake reports, so a session that an earlier extension's slow shutdown
keeps open never tells a sender it started a turn; Pi reports no cancelled or failed switch or fork,
so after one the session refuses until the user prompts again. `/reload` and quit emit only `session_shutdown`, so a
message that arrives before intercom's own handler can still be taken. It is then
sent as a displayed `pi-intercom-message` custom message whose details name the advisory sender and message
id and carry the sender's text for display, with the slot rechecked beside `sendMessage`. Core's `registerSessionWake` decides the
disposition: an idle session is `woken`, a busy one `queued` and continued at settle, and a session
with a dialog open or interrupted by its user `held`, appended without a turn until the dialog
closes or the user prompts again. Pi reveals an interrupt only once the run has settled, so a
message reaching a run the user just interrupted is reported `queued` and then waits for the next
prompt; the sender's text names both outcomes. Nothing limits how many messages arrive or how many turns they
start, as with Claude Code's cross-session messages; a loop between sessions runs until the user
interrupts it or turns receiving off. Receiving resets to on with each session start; nothing is
persisted.
The frame names the sending session and how to reply, and says the message comes from another
agent session, not its user. Framing, sending through the wake, and the latest-reply read are core's
shared [agent messages](../pi-cosmic-core/src/host/agent-messages.ts), which pi-subagents uses for
its main agent too; a message sent the moment the session starts streaming arrives as steering. In
model requests the frame is the body of core's [message-origin
marker](../../docs/architecture/pi-boundaries.md#model-visible-extension-messages), its one
delimiter, which names the sending session from the stored details, so a sender's text can neither
pose as the user nor close the marker; the stored message keeps the bare frame. The chat view shows
the sender's text from the details instead, never the frame's reply instructions.

## Tools and command

The tools register only for main agents of reachable sessions; subagent children never load the
package. That keeps cross-session messaging a main-agent capability by design, not a security
boundary: any process of the same OS user, a subagent's shell included, can read the records and
complete the handshake. A peer is a registry record of another runtime whose owner isn't known to be dead,
addressed by session id; an unknown one is refused as `session_not_found`. Among records sharing
an id, the one session that answers `Describe`, proving it holds its token, is addressed, so a
suspended Pi's leftover record doesn't hide its live twin; several answering sessions are refused
as `session_ambiguous`; with none, the most informative failure, a refusal before a timeout before
silence, is reported regardless of listing order. Listing describes every record under the
1.5-second `Describe` deadline, marks one that refused unavailable, one that held the connection
past the deadline unresponsive, and one nothing answered for unreachable, and counts duplicates
only among answering sessions. Owner liveness can spawn `ps`, so it is checked only for a record that
didn't answer, at most eight at once, and a silent record whose owner is dead is skipped. A send that times out or loses its connection reports an uncertain
outcome and tells the model not to resend. A session reloading under its id refuses as
`session_unavailable` while it closes, then is briefly unregistered or not yet listening, which
looks like `session_not_found` or `session_unreachable`; each proves nothing was handled, so a send
or read resolves the id again and retries once after 250 ms, a wait the caller's abort ends, before
reporting it. A session that keeps refusing, or whose replacement took another id, is reported
after that one retry. Nothing else is retried. `session_send` is model-only; list and read return
`pi-intercom/session` structured results to codemode scripts. Arguments go through core's
`toolArgumentPreparer`; the message length cap is stated in the tool description rather than the
schema, so an overlong message reaches the tool and is refused as `session_message_too_long`,
never cut. Refusals are error results with a
compact issue. [Renderers](src/tools/render.ts) show sessions by name and a send's message or a
read's reply as the session wrote it, rendered as markdown: bounded in a collapsed preview body, and
behind the row's `message` or `reply` tag in compact style. A list and a read only look, so they
are neutral, a read stating the session's state and, without a reply, saying so in its heading.
Full ids and directories appear only expanded, and the agent's procedures only in the result the
model reads. Listings distinguish matching names with a short suffix shared by duplicate ids;
the duplicate warning marks ambiguous sessions. Replay is anchored to `/intercom`, whose
`receive on|off` flips the per-session receive switch. `/intercom list` forwards the invoking
turn's abort signal when available and posts no result or warning after cancellation or session
replacement.

## Tests

[Entrypoint tests](tests/entrypoint.test.ts) protect child import exclusion and root replay registration.
[Registry tests](tests/registry.test.ts) cover private atomic writes, refused links and unsafe
records, listing diagnostics, the evidence-based sweep, and socket path reservation.
[Transport tests](tests/transport.test.ts) cover the handshake against rogue listeners, connection
bounds, stale sockets, oversized frames, deadlines, and shutdown with answers still owed.
[Application tests](tests/application.test.ts) cover registration modes,
rewrites, replacement, removal, a startup that doesn't wait for its sweep, and peers
reaching live sessions. [Message tests](tests/message.test.ts) cover the inbound message and
[presentation tests](tests/presentation.test.ts) the tool rows.
[Delivery tests](tests/delivery.test.ts) cover dispositions, holds, retirement, and the
receive switch. [Tool tests](tests/tools.test.ts) cover listing, sends
between two runtimes, a recipient reloading meanwhile, reads, refusals, uncertainty, and issue
wording;
[telemetry tests](tests/telemetry.test.ts) keep content out of logs and spans over real sockets,
an unauthorized call included. User-facing
behavior is in the [README](README.md).
