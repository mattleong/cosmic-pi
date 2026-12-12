# Better OpenAI architecture

Better OpenAI adds subscription usage, fast-mode request injection, provider-native
compaction, image generation, and settings to Pi. This document maps ownership and
the invariants that make those integrations safe. Module boundaries may change
while those responsibilities remain explicit.

## Ownership and dependencies

| Owner                                                                                                | Responsibility                                                                                                              |
| ---------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| [Application](src/application.ts) and [Layer](src/layer.ts)                                          | Pi commands/events, one session runtime, activation authority, synchronous projections, and service composition.            |
| [Config store](src/config/store.ts)                                                                  | Resolved configuration, serialized settings/fast commits, and committed-config notifications to consumers.                  |
| [Usage](src/usage/controller.ts)                                                                     | Refresh admission, polling, stale-result rejection, and usage projections.                                                  |
| [Fast mode](src/fast/service.ts)                                                                     | Desired versus model-eligible state and the scoped ingress for synchronous request-injection receipts.                      |
| [Compaction](src/compaction/service.ts)                                                              | Owned checkpoints, complete-context reconstruction, encrypted reuse, and safe native fallback.                              |
| [Images](src/image/service.ts)                                                                       | Session-owned eager generator/decoder capabilities, captured requests, bounded streaming, validation, and file publication. |
| [Settings](src/settings/controller.ts), [menu](src/settings/menu.ts), and [UI](src/ui/primitives.ts) | Eager command routing, optional settings UI, and pure footer data. Cosmic UI owns shared surfaces and the custom footer.    |

Core supplies runtime, configuration, HTTP, process, and file primitives. Code
Previews supplies the image tool's presentation shell and replay bridge. Pi owns
authentication refresh, tool execution, transcript persistence, and native image
rendering. [Codex auth](src/auth/codex-auth.ts) obtains credentials only through
Pi's model registry and keeps them redacted until the HTTP boundary. Provider
bodies, native decoder errors, and secrets stay out of diagnostics.

## Lifecycle and configuration

Factory loading registers `/openai`, the service-free `openai-image` message
renderer, its [message-origin marker](../../docs/architecture/pi-boundaries.md#model-visible-extension-messages)
(the user's `/openai image` result, never automated text), and the renderer-only
image replay bridge. `session_start` creates the
session runtime, loads trusted preview settings, initializes services, and activates
the current session's image command/tool and request-injection ingress. The replay
bridge publishes only after successful tool registration; startup settlement
closes unsuccessful adoption. Replacement or shutdown revokes publication and
scheduling authority before clearing projections and disposing scoped work.

Startup initializes the image generator and decoder capabilities alongside compaction
state and checkpoint decoding/repair, and settings routing/completion. Compaction
converters load eagerly; the package-specific settings menu loads only on eligible use,
not in an awaited factory or startup step. Configuration, trusted preview settings, and
fast intent still settle before activation. The shared Cosmic UI command shell remains
eager; separating that shared UI graph is outside this package's ownership.

Commands and retained tool definitions capture their originating session's
authority. Delayed UI callbacks and queued image delivery check it beside the host
action, so an old invocation cannot enter a replacement runtime or repaint its UI.
A retired durable commit may finish privately; it cannot restore projections or
notify. Compaction hooks capture the same authority: retirement cancels pending
compaction and prevents delayed context repair or payload rewrites from reaching
the host. See [compaction lifecycle tests](tests/compaction-lifecycle.test.ts),
[extension lifecycle tests](tests/extension.test.ts),
[image admission/delivery tests](tests/image-registration.test.ts), and
[host failure tests](tests/host-ui.test.ts). Settings menu waits remain interruptible in
the originating runtime; module caching never carries session authority. Image decoder
capabilities initialize with the session Layer, while request fibers own HTTP, process,
and file work. A menu import rechecks invocation authority before reading configuration
or opening a surface. Commands and compaction hooks retain the exact admission signal
across import/queue waits; a cleared or replaced live host signal cannot revive an
aborted invocation. Menu import failures report a settings failure. See
[lazy-loading tests](tests/lazy-loading.test.ts),
[compaction lifecycle tests](tests/compaction-lifecycle.test.ts), and
[settings tests](tests/settings-controller.test.ts).

`OpenAIConfigService` owns configuration independently of usage. Settings and fast
mode commit through it; images and compaction read its dedicated configuration
projection. Usage registers a scoped observer under the configuration update gate
before starting polling, so initialization cannot miss a concurrent change.
The [usage controller](src/usage/controller.ts) is the only writer of the usage projection,
including context changes, and installs configuration updates through core's
subscription refresh gate. Lock order is configuration, then document, then
refresh; refresh commits never acquire configuration or document locks.
Publication authority is checked beside each host callback, so a late refresh
cannot restore a retired view. See [usage controller tests](tests/usage-controller.test.ts).
Project configuration requires explicit trust, and writes preserve unknown JSON
fields. A durable fast transition commits its document, private state, and
synchronous projection together through the store's `afterCommit` region, without
reacquiring the fast permit.
Waiting and preparation remain interruptible. Startup writes only when `--fast` or `--ultrafast`
changes resolved intent; model switches stay in memory. Changing only the reset-time display
reformats the cached reading locally. Settings and fast commits that leave usage polling
and eligibility unchanged preserve in-flight results and neither wake polling nor force
a refresh. See [usage service tests](tests/usage-service.test.ts),
[configuration decoding tests](tests/domain.test.ts),
[config service tests](tests/config-service.test.ts), and
[fast commit tests](tests/fast-service.test.ts).

[Fast model policy](src/fast/models.ts) resolves the requested mode against the actual
provider/model for every injection, including native compaction. Pausing does not
write a different intent or downgrade to priority. Codex routing hints additionally
require the canonical API and endpoint. The child bridge reuses this public policy;
it owns child request hooks while Better OpenAI projects the selected child mode
read-only for its footer and compaction, without touching the host's fast settings.

Session start, fast toggles, and model switches close the session's pooled Codex
sockets through Pi's session cleanup registry, never without a session id, so the
next request reconnects with current routing headers and full context. A busy
session defers the reset until its next `before_provider_headers`; shutdown drops
a pending reset. See [transport reset tests](tests/codex-transport-reset.test.ts).

Usage visibility comes from Cosmic UI: hiding it suppresses automatic requests
and both footer/status output paths, while `/openai usage` remains available.
Visibility/context changes invalidate pending usage results and clear cached readings.
A transient usage failure keeps the last success marked stale on both surfaces only for
the same eligible model, account, and access token. Existing footer updates measure its
age from the last successful refresh without scheduling additional work. The controller compares a private
token digest, never published to renderers. Authentication failures clear cached usage;
manual checks always report the current attempt. The usage service
remembers the last visibility the host observed, and clears or refetches at once
when it changes; footer rendering only reads it. Services publish
immutable snapshots; synchronous renderers and provider hooks read those snapshots
without running effects. Shared host rules are in
[Pi boundaries](../../docs/architecture/pi-boundaries.md).

## Compaction and transcript authority

[Projection](src/compaction/projection.ts) uses public Pi transcript APIs and
pi-ai's Responses converters, with the native provider's tool and grammar options.
Injection also emits per-reply `configuration_update` items when the provider
payload carries them. Projection and injection omit the same leading instruction
prefix while preserving later system updates. Checkpoints live in ordinary
branch-local compaction entries with typed extension details; the original branch
remains navigable. Projection also owns version checks, model eligibility, and checkpoint
matching alongside eagerly imported converters. Each compaction service directly owns
its covered-input cache; plaintext repair remains independent of whether checkpoint
creation is enabled.

Pi's extension loader aliases only pi-ai's root, `compat`, `models`, `oauth`, and
`providers/all` entrypoints, so the converters' public `api/*` and `utils/*`
subpaths load this package's pi-ai copy. New checkpoints are created only when
that copy's `PI_AI_VERSION` equals Pi's; otherwise Pi compacts and Better OpenAI
warns. Repair and injection still use existing checkpoints, because injection
replaces only a covered prefix that exactly matches Pi's payload.

[Context reconstruction](src/compaction/context.ts) remains active for an owned
checkpoint even after compaction is disabled or the model changes. It reconstructs
complete plaintext, including tool results/images, canonical system updates, and
branch-local context edits, without mutating history or crossing an earlier
ordinary Pi compaction boundary. Retry omissions are accepted only for eligible
assistant responses on the active branch; stored omission metadata cannot delete
user, system, tool, successful assistant, or future-tail messages.

Repair uses `context_with_system` because Pi's conversation-only hook cannot repair
prompt/tool authority. Origin markers are applied in `context`, before every
`context_with_system` handler; repair accepts a marked message as its stored message
and rebuilds the restored prefix from stored messages, so a checkpointed session sends
those messages unmarked and its checkpoint still matches, rather than cancelling the
request. It replaces only a verified native session prefix and keeps other extensions'
appended context. A branch with neither an owned checkpoint nor a
retry-omittable reply has nothing to repair and skips the comparison. Failed repair
aborts the request: Pi otherwise contains extension exceptions and could continue
with incomplete context.
Encrypted reuse additionally requires matching-model, JSON-equivalent provider
prefixes. New covered omissions or edits invalidate reuse; complete plaintext is
the safe alternative. Injection keeps the latest covered projection serialized,
keyed by checkpoint, model, configuration-update mode, and covered omissions, and
consults it only after the covered-edit check. See
[context tests](tests/compaction-context.test.ts) and
[projection tests](tests/compaction-projection.test.ts).

[Fallback](src/compaction/fallback.ts) prepares native compaction from that same
reconstructed history through public Pi APIs, preserving tool groups, prior
ordinary summaries, file operations, auth, routing, and Pi's retry settings. It
cancels if no safe cut exists or Pi would persist a stale system/tool snapshot that
supersedes repair. It never hands Pi incomplete preparation. Usage is returned on the native
compaction result; cost remains Pi's catalog estimate for the captured model.
See [compaction service tests](tests/compaction-service.test.ts).

## Image isolation and publication

The image service owns its generator and decoder capabilities from session startup.
Each request captures context and configuration before generation, so concurrent requests
keep their own model/workspace/configuration under the same request timeout.
The service reports generation, validation and optional saving at the start of each
stage. The registering session publishes these as live tool updates or transient
command widget rows, clearing rows on settlement or retirement. Progress is not
part of a saved receipt.
[Input](src/image/input.ts) enforces workspace containment. See
[image service tests](tests/image-service.test.ts) for concurrent admission and timeout cleanup.
[Output](src/image/output.ts) validates generated bytes and owns temporary files
by identity. It closes the written/synced file before publication, then commits at
an exclusive hard link. Cleanup removes only the owned temporary file; a
post-commit identity mismatch never removes a destination that may now belong to
someone else. [Resource tests](tests/image-resources.test.ts) protect collisions,
interruption, and lost verification.

[Sharp](src/boundary/sharp.ts) runs only in the shipped
[one-shot decoder](src/boundary/sharp-decoder.mjs), through core's bounded process
runner with a fixed executable/helper and no shell or caller-supplied environment.
It fully decodes animation pages under byte/pixel/output limits; only bounded,
schema-decoded format metadata returns. One process-wide permit serializes decoders;
concurrent calls wait interruptibly, bounded by the caller's tool timeout or abort,
and the permit remains held through cleanup. Decoding stays disabled, with a distinct
unavailable error, after unconfirmed child exit, including partial spawn: scope
success or a successful kill request is not proof of termination. Deadlines
and process isolation are neither an OS memory sandbox nor an unconditional
shutdown deadline. See [adapter tests](tests/sharp.test.ts) and
[real-process tests](tests/sharp-process.test.ts).

[Tool-result projection](src/image/tool-result.ts) owns the versioned structured
result. Normal content keeps one native image and byte-free details; structured
encoding failure preserves the generated receipt instead of rolling it back.
The [native codemode contract](README.md#native-codemode) explains retention and
host limits; [SDK tests](tests/native-codemode.test.ts) verify the pinned host.

Image commands and tools share classification and content rendering. Historical
replay never executes images or borrows a later session's settings/scheduler.
Custom messages can render before startup without restoring delivery authority.
See [replay tests](tests/tool-replay.test.ts) and the
[shared presentation contract](../../docs/architecture/tool-presentation.md).
