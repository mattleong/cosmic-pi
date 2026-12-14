# Cosmic Core architecture

Cosmic Core provides shared runtime, coordination, platform, and host-boundary contracts. It is a
library, not a Pi extension: it registers nothing of its own and owns no process-wide runtime;
host helpers such as the session wake register handlers only on the caller's extension API. The
only process-wide hook is the host-exit guard's `exit` listener, present while a guard is held.
Feature policy, provider schemas, and UI remain in consumer packages. The module map below describes the current
implementation; the ownership and lifecycle guarantees are what refactors must preserve.

## Ownership and dependencies

| Area                                                                               | Owns                                                                          | Consumer retains                                               |
| ---------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- | -------------------------------------------------------------- |
| [Runtime](src/runtime/)                                                            | Managed-runtime creation, session replacement, invocation authority, disposal | Application Layer, startup work, host activation               |
| [Coordination](src/coordination/) and [projection](src/projection.ts)              | Refresh admission, cancellation, atomic state/snapshot publication            | Eligibility, transition policy, renderer behavior              |
| [Platform](src/platform/)                                                          | Typed documents, HTTP, safe files, processes, and opt-in cross-process locks  | Domain validation, retry policy, resource-specific recovery    |
| [Configuration](src/config/)                                                       | Scoped document access, tolerant decoding, atomic settings commits            | Schemas, defaults, trust decisions, effective-value resolution |
| [Commands](src/host/command.ts) and [capabilities](src/host/session-capability.ts) | Command routing and checked synchronous capability exchange                   | Command actions, protocol identity and admission policy        |
| [Session wake](src/host/wake.ts)                                                   | When notices start, continue, or wait for a turn                              | Notice content, reminders, extra settle work                   |
| [Agent messages](src/host/agent-messages.ts)                                       | Message frame, delivery through the wake, latest-reply reads, delivery text   | Sender labels, reply tools, notice types, refusals             |
| [Message origins](src/host/message-origin.ts)                                      | Request-only origin marker for custom messages, marker neutralization         | Message types, who authored each, origin wording from details  |
| [Tool arguments](src/schema/tool-arguments.ts)                                     | Pi `prepareArguments` hooks: blank optionals, Pi-equivalent coercion, errors  | Parameter schemas, field aliases, tool-specific shape checks   |
| [Test kit](src/testing/)                                                           | Shared deterministic Layers, host fixtures, and scoped process/SDK harnesses  | Feature-specific fakes and behavioral assertions               |

Consumers use [narrow public subpaths](README.md#public-entrypoints) mapped directly to cohesive
source modules. The public [root](index.ts) retains every export, but importing it also loads the
HTTP, process, and RPC implementations. Root and subpaths share the same service definitions,
Layers, and module-local state; they do not create parallel owners. Core never imports extension
packages. Shared helpers belong here when consumers need the same contract, not merely similar code.

The [file-only Node platform](src/platform/node-file.ts) composes document, filesystem, and path
services without importing HTTP. The [combined platform](src/platform/node.ts) adds HTTP explicitly.
Managed runtime logging uses only Node filesystem/path modules. Document locks retain synchronous
process-identity checks; the asynchronous macOS liveness probe loads the bounded process runner only
when invoked. Importing file helpers therefore does not load the unrelated Effect HTTP, process, or
RPC graphs. None of these imports acquires resources; consumer scopes still own acquisition.

[Host adapters](src/host/) translate Pi callbacks, commands, and messages. Runtime and coordination
use their guarded callbacks; the adapters in turn use core's schema, text, and document helpers.
Keeping them in core avoids a package dependency cycle without requiring a shared host barrel.
The dependency-free [`host-environment`](src/host/environment.ts) entrypoint exposes
`isSubagentChildProcess` so an extension can reject child sessions before loading its application.
The [isolated source-loader test](tests/public-entrypoints.test.ts) exercises narrow host, runtime,
and file behavior with unrelated platform imports forbidden, and verifies shared document ownership
across the root and subpaths.

`tool-arguments` is separate because it imports `pi-ai` values, an optional peer that only
tool-owning consumers provide. Runtime checks and coercion use `pi-schema`; cached strict checks
never coerce authenticated proxy payloads. Its preparer drops empty and whitespace-only optional
fields, except whitespace in fields the tool names as literal text, and drops an optional null only
where the field schema rejects null, as Pi does. It then runs Pi's own `validateToolArguments` so
the result is exactly what Pi then accepts, rejects blank required text, and turns failures into
bounded `[invalid_arguments]` errors that name paths, allowed values, and replacements for unknown
fields. A union's issues narrow to the branches selected by a property that every branch declares
as an enum or const; untagged unions use pi-schema’s closest-branch diagnostics. The result is
checked against the same JSON Schema while retaining the host’s parameter `Static` type. Pi substitutes `{}` for malformed tool-call JSON before the hook runs, so
such a call is reported by its missing required fields rather than Pi's parse error. The
[tool-argument tests](tests/tool-arguments.test.ts) anchor this behavior.

Pi 1.10 still types extension declarations with TypeBox. Those declarations use native TypeBox
builders, including `Type.Enum`; no validator imports TypeBox at runtime.

[`ForeignCallable`](src/schema/foreign-callable.ts) is the only sanctioned way to admit a function
received from another package. Its schema checks callability alone: parameter types are a
documented contract that cannot be verified at runtime, and the `void` result is untrusted. Callers
invoke it through `Effect.try`/`Effect.tryPromise`, or `invokeBestEffort`/`invokeHostCallback` on a
synchronous host path, and decode the returned value with Schema.

The SDK test entry is separate because it imports Pi SDK and `pi-ai` values; ordinary fixtures need
only the Pi coding-agent peer. The nominal keybindings fixture has a narrowly scoped type assertion
because Pi exposes no constructor. Review that bridge when upgrading Pi rather than spreading the
exception into consumers.

## Session and publication lifecycle

The host creates a managed runtime and supplies it to the
[session slot](src/runtime/session-runtime.ts). A new start immediately revokes old invocation
and publication authority, then serializes disposal and startup. Only the current generation can
activate its startup result. The runtime factory and startup receive a generation check, not execution authority.
The managed runtime provides logging and the application Layer, not the entire Pi API. Supply
only the required host capabilities at composition. Synchronous `onActivated` registration receives
a bound handle, but cannot run, fork or publish through it. A throw rolls back the generation and
disposes it; a synchronous replacement wins even if the older registration subsequently throws.
Only a successful registration publishes the handle. Optional `onPublished` work may then execute
without making an integration failure fatal. At host event admission, `slot.current()` captures
that handle; retained callbacks use its `run`, `fork`, and synchronous `publish` rather than reading the slot
again. Revocation rejects new runs, skips forks and publications, and cannot be undone by a successor.
The managed runtime refuses already-aborted work and closes admission synchronously at disposal,
before a command's synchronous prefix or a lazy Layer build can run.
Work already admitted must check publication at the final host call, including after an uncancellable wait.
Commands invoked during startup keep their invocation authority through activation;
replacement, shutdown, or runtime removal permanently revoke it. A failed startup effect logs only a
static class, `failure` or `defect`, through the runtime's logger before disposal; error tags and
messages are never logged. A Layer that fails to build has no logger, so its only signal is the
consumer's start-failure hook. Services and background fibers acquired inside the runtime close
with its scope. Disposal failures never reject slot shutdown. A disposal observer receives only `throw`
or `rejection`; managed runtimes with a file sink append a single cause-free record on rejection,
with a one-second diagnostic budget independent of the retired logger's queue.

[`withCapturedHostSignal`](src/host/invocation.ts) pins the exact signal captured at operation admission on a typed host context. Other Pi getters remain lazy and retain their original receiver, including their retirement checks. The caller still owns session-generation admission and rechecks it after asynchronous loading; the forwarding context never extends session authority.

Synchronous renderers consume detached snapshots. The [projection transaction](src/projection.ts)
keeps waiting, transition work, and snapshot preparation interruptible; external publication,
internal snapshot replacement, and authoritative state assignment form one narrow uninterruptible
commit. Failed preparation/publication leaves authoritative state and the internal snapshot unchanged.
A transition that returns its current state keeps the published snapshot without projecting or
publishing again. Snapshots reuse, by reference, subtrees this copy of core already validated and
froze, so preparation cost follows what changed.
Consumers guard the actual host publication against retired-session authority, including when an
already-admitted durable commit is allowed to finish.

Refresh coordination follows the same ownership principle: admission cannot be interrupted between
claiming work and installing cleanup, but work and joiners remain interruptible. Background polling
logs a cause-free warning and continues after a failed refresh; only interrupting it stops polling.
A revision bump or key change during a fetch discards its result; invalidation waits for an
in-progress commit. Each refresh runs under the caller's stable `spanName`.

## Session wake

[`registerSessionWake`](src/host/wake.ts) decides when an extension's notices reach the model. A
notice starts a turn only while the session is idle. While it is busy the notice is sent without a
turn, so Pi appends it at turn end outside the steering queue Esc clears, and the settling run
continues while such a notice (`hasUnansweredNotice`) follows the model's latest reply. A notice
appended after the last settle boundary, or during a compaction, gets one hidden wake message once
the session is idle. A run counts as busy from `agent_start` until the owner's own `agent_settled`
handler, because Pi marks the session idle before it awaits each extension's handler; a notice in
that window is owed, and the handler then wakes or, after an interrupt, holds it. After an interrupt
notices only append until the user's next non-extension input. With `holdDuringDialogs`, an open
extension dialog also defers the wake until it closes, and a run settling under an open dialog leaves
its notice owed until then. The poll for idleness has no limit; it ends once a run starts, whose
settle continues for the notice or wakes for it.

Pi defers a turn started while it emits `agent_settled` and runs each deferred turn in full, which
also keeps a headless prompt open until the wake's turn ends. The first owner to start a turn there
announces it on Pi's shared event bus, and the other owners leave their notices to that turn instead
of starting another, both at their own settle and for notices delivered before it begins. Each still
polls for idleness: a turn that fails before it begins emits neither `agent_start` nor
`agent_settled`, so an idle session means it never started. All notices for one owner share a single
pending idle check. Closing or changing sessions or branches retires that check along with the
notices, even when the host still has its callback queued. A retained settle callback cannot consume
a successor's notice or request continuation once its run, session or branch has retired.

`deliver` reports `woken`, `queued` for a busy session, `held` after an interrupt or behind a
dialog, `closing` while the session is being replaced or shut down, or `refused`. Pi reveals an
interrupt to an owner only in its own `agent_settled` handler: `ctx.signal` is gone once the agent
loop ends, and an abort during a settle boundary, compaction, or tool call leaves no aborted
assistant message. A notice in that window is therefore reported `queued` although it then waits for
the user's next prompt, so the shared busy wording says both.

Wakes are held, and `closing` reports true, from `session_before_switch`, `session_before_fork`, or
`session_shutdown` (and from `hold`), because Pi aborts the run and then emits `session_shutdown` in
load order: an earlier extension's slow handler would otherwise leave an idle session that a notice
could wake. A notice delivered then is appended without a turn and reported `closing`; agent-message
senders check `closing` first and refuse instead, since the session may never read it. Pi reports no cancelled or failed switch or fork, such as `/fork` of an unsaved session,
so the hold then lasts until the user's next non-extension input or a new session. `/reload` and quit emit only `session_shutdown`, so until an owner's own
handler runs, a notice can still start a turn the session's disposal then aborts.

Pi chains `agent_before_settle` results across handlers, keeping the last defined `entries` and
`continue`, so each owner returns `undefined` when it has nothing to add and keeps earlier handlers'
entries otherwise. [Real Pi sessions](tests/host-wake-session.test.ts) pin two owners continuing
their notices, one turn for both at a settle, the interrupt window, and replacement.

## Message origins

Pi sends a custom message to the model as ordinary user text. [`registerMessageOrigins`](src/host/message-origin.ts)
installs one `context` handler per extension that wraps the extension's listed message types in a
`pi_extension_message` marker naming the extension, the type, and who wrote the content, derived
only from the message's type and `details`. It replaces matching elements' content in place and
returns nothing, because Pi folds every system message into a single leading one when a `context`
handler returns a list, and it stays in `context` so it always runs before Better OpenAI's
`context_with_system` repair. Only the model request changes: Pi hands handlers a copy, which
[the request-chain tests](tests/host-message-origin.test.ts) check through Pi's own
`ExtensionRunner`, as the test host's `modelContext` does for every package. Markers inside content,
disguised or split across parts, are neutralized; a later transformation that matches the request
against the stored transcript accepts a marked message through `withOriginMarkerOf`. The [shared contract](../../docs/architecture/pi-boundaries.md#model-visible-extension-messages)
says how consumers choose an origin.

[Bounded NDJSON framing](src/platform/bounded-ndjson-rpc.ts) for Effect RPC caps every frame,
complete or still buffered, in UTF-8 bytes and throws on oversized or malformed frames so the
transport closes the peer. `latestAssistantText` reads the latest assistant reply on a branch within
a byte limit, and `isSubagentChildProcess` reports the pi-subagents child marker so extensions can
stay out of child sessions.

## Persistence and resource safety

[Scoped settings](src/config/scoped-config-store.ts) resolve project, global and default values per field. The winning source comes from successfully decoded values, not raw key presence. Diagnostics are bounded, scope-qualified paths and issue kinds; neither rejected values nor arbitrary document keys belong in them. Normalization keeps the winning scope. Untrusted project files are not probed.

[JSON document writes](src/platform/json-document.ts) resolve the document's real path first:
symlinks are followed (a dangling link to its missing target), so a linked document stays a link and
its target is replaced. Each write and modification is serialized on that real path within the
process, then across same-host processes by a [document lock](src/platform/json-document-lock.ts):
a `CrossProcessLock` whose private root is a `.<name>.lock` directory beside the document. The root
stays after release, because removing it would race writers creating owner records inside it. Waiting is bounded (five seconds by default) and fails as a typed
`lock` document error; a crashed writer's lock is reclaimed by the next writer. A waiting writer
re-probes an owner it already found not dead at most once a second. Writing creates the
document's directory. Reads take no lock and rely on the atomic replacement. Feature stores validate
their schemas and combine durable writes with private state/projection installation where those must
agree. Default seeding rechecks existence inside the modification, and trust gates exclude untrusted
project paths before any read. Atomic file replacement prepares and validates before its rename commit.
Conditional removal uses the same writer lock, checks the complete expected JSON and file identity,
and refuses links at the file or its containing directory, multiple hard links, and other users' files.
A successful unlink and its optional non-failing publication hook commit together before lock release.

Process and safe-file capabilities are explicit dependencies; file or network Layers do not silently
supply process execution. Platform support is limited to macOS and Linux. Scoped process cleanup
reports confirmed exit separately from a successful kill request. One release owns cleanup across
success, failure and cancellation, independent of the optional observer. Its
`pi-cosmic-core.process.cleanup` span records only the confirmation outcome. Process-tree sweeps wait for
observed process-group absence; inspection failures and deadlines remain uncertain. The
[host-exit guard](src/platform/process-group-exit-guard.ts) covers a detached group from
acquisition until its owner confirms settlement or closes the scope. The bounded process runner guards
each `detached` request until its sweep confirms the group gone or its scope closes. Each loaded copy of core keeps
one guard registry and installs a single synchronous `exit` listener only while a guard is held;
when the host exits without closing scopes, that listener sends `SIGKILL` to every guarded group.
It reaches only those groups, never processes that leave them, and nothing runs after host
`SIGKILL`. Owners release a guard as soon as the group settles so a reused ID is never killed. A failed
acquisition may leave cleanup uncertain, so callers must not infer resource release from an error
alone. Safe-file access validates containment, file identity, bounded reads,
and unchanged size/modification metadata across the read.

[Private files](src/platform/private-file.ts) are the shared no-follow mechanism for this user's
0700 directories and 0600 files: ensured directories must be real directories of this user and are
tightened to 0700, files are created exclusively and synced, replacement commits by an uninterruptible
rename with nothing fallible after it, and a failed write removes only the file it created. Failures
are a `PrivateFileError` with a bounded reason and no path or OS message. The cross-process lock
shares its ownership and mode checks. Acquisition, and a document lock's release, wait for their
fsyncs on the libuv thread pool; lease callbacks are synchronous, so they fsync inline.

[Cross-process locks](src/platform/cross-process-lock.ts) are an opt-in, same-host capability.
Exclusion requires the same private root and actual shared-resource namespace. `tryAcquire` does
not wait for another owner; callers own retries and the returned lease. It can't be interrupted, so
callers that must not lose its lease acquire in an uninterruptible region. Other fibers run between
its fsyncs; each liveness check and the commit it guards stay synchronous, so the protocol tolerates
them as it does other processes. `crossProcessLockHolder` names a slot and its
owner's process id for diagnostics without touching the lock. Recovery requires positive process-death
evidence and a quiescent journal. Owners record their process start time when the OS reports it,
read independently of the time zone and locale, so a live PID whose start time differs counts as
dead: a reused PID does not hold a lease forever. A recorded start in another format proves
nothing and leaves liveness unknown. `probeProcessLiveness` exports that check for consumers that
record owners of their own private state; on macOS it runs `ps` through the bounded process runner
so it never blocks the event loop. The synchronous `processLiveness` can block on `ps` for up to two
seconds and is reserved for synchronous ownership commits, such as lock recovery, where an
asynchronous gap would let another owner act between the check and the commit.
An uncancellable native mutation retains the lease until its real completion callback settles it; a
dead owner with pending native work fails closed.

Recovery barriers prevent a stale reclaimer from moving a successor. Successful normal release
cleans only its exact owner; recovery/crash/malformed artifacts can remain without a global storage
bound. There is no routine reset or online garbage collector. Offline recovery must stop participants,
inspect evidence, and independently establish native settlement before removing pending evidence.
Deleting coordination files cannot replace a caller's credential quarantine or recovery policy.

## Host integration and verification

Pi owns the terminal. Host logging must never write to stdout/stderr. A managed runtime's optional
[file sink](tests/host-logger.test.ts) waits for the first record before resolving the directory,
rotating or opening the log. One scoped writer drains a bounded queue of complete JSON lines without a periodic timer.
Oversized records are replaced and a full queue drops new records with a coalesced loss warning.
Shutdown stops admission and waits for pending writes before closing the file. Callers redact
diagnostics before logging; a broken sink cannot fail the runtime. Standalone runners use the quiet
host logger. First-write rotation does not bound high-volume feature logs within a session, so those
need their own retention policy.

The [workspace Effect guide](../../docs/architecture/effect-v4.md) and
[Pi boundary guide](../../docs/architecture/pi-boundaries.md) define shared contracts. Behavioral
anchors are the [session lifecycle](tests/session-runtime.test.ts),
[atomic projection](tests/projection.test.ts), [refresh ownership](tests/refresh-coordinator.test.ts),
[subscription refresh](tests/subscription-refresh.test.ts), [session wake](tests/host-wake.test.ts),
[message origins](tests/host-message-origin.test.ts),
[document races](tests/json-document.test.ts),
[document files and processes](tests/json-document-files.test.ts),
[process cleanup](tests/process-runner.test.ts), [host-exit guard](tests/process-group-exit-guard.test.ts),
[safe-file](tests/safe-file.test.ts), [private-file](tests/private-file.test.ts), and
[cross-process recovery](tests/cross-process-lock.test.ts) tests. These protect observable guarantees;
module names and helper placement may change with ownership.
